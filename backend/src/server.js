require('dotenv').config({ quiet: true });
  
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');

const log = require('./utils/logger');
const { db, authAdmin, FieldValue } = require('./firebaseAdmin');
const { connectDB, getDB, getDatabase, cerrarConexionMongo } = require('./db/mongodb');
const verifyToken = require('./middleware/verifyToken');
const { invalidarCacheUsuario } = require('./middleware/verifyToken');
const { enviarOtpCorporativo } = require('./services/corporateEmail.service');
const { obtenerClavesGemini } = require('./utils/gemini');
const recordatoriosStarlink = require('./services/starlinkReminders.service');
const { crearServicioRecordatorios } = recordatoriosStarlink;
const inventorySyncBase = require('./services/inventorySync.service');
const inventorySync = inventorySyncBase;
const driveOperaciones = require('./services/googleDrive');
const ragCategorias = require('./services/ragCategorias.service');
const rag = require('./services/rag.service');
const webEmpresa = require('./services/webEmpresa.service');
const auditoria = require('./services/auditoria.service');
const reportesAuditoria = require('./services/reportes-auditoria.service');
const sugerencias = require('./services/sugerencias.service');
const anuncios = require('./services/anuncios.service');
const {
  prepararContenidoIndexable,
  prepararFragmentos,
  tituloSeccionDelFragmento,
} = require('./services/ingesta.service');
const {
  DRIVE_MAX_ARCHIVOS,
  DRIVE_INLINE_MAX_BYTES,
  DRIVE_TEXTO_MAX_CHARS,
} = require('./services/googleDrive');

const app = express();

// ------------------------------------------------------------
// SEGURIDAD Y LÍMITES DE ENTRADA
// ------------------------------------------------------------
// Lista blanca opcional: si FRONTEND_ORIGINS no está definida se mantiene el
// comportamiento histórico (cualquier origen) para no romper despliegues.
const ORIGENES_PERMITIDOS = String(process.env.FRONTEND_ORIGINS || '')
  .split(',')
  .map((origen) => origen.trim())
  .filter(Boolean);

function crearLimitador({ ventanaMs, maximo, mensaje }) {
  const registros = new Map();
  return (req, res, next) => {
    const clave = req.user?.uid || req.ip || req.socket?.remoteAddress || 'anonimo';
    const ahora = Date.now();
    const registro = registros.get(clave);
    if (!registro || ahora > registro.reset) {
      registros.set(clave, { cuenta: 1, reset: ahora + ventanaMs });
      return next();
    }
    registro.cuenta += 1;
    if (registro.cuenta > maximo) {
      const reintentarEn = Math.max(1, Math.ceil((registro.reset - ahora) / 1000));
      res.setHeader('Retry-After', String(reintentarEn));
      return res.status(429).json({ ok: false, error: mensaje, reintentarEn });
    }
    if (registros.size > 5000) {
      for (const [k, v] of registros) if (ahora > v.reset) registros.delete(k);
    }
    return next();
  };
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

app.use(cors({
  origin(origen, callback) {
    if (!origen || !ORIGENES_PERMITIDOS.length || ORIGENES_PERMITIDOS.includes(origen)) {
      return callback(null, true);
    }
    return callback(new Error('Origen no permitido por CORS.'));
  },
  // X-Consulta-Id: el chat lo usa para valorar cada respuesta.
  // Content-Disposition: nombre de los reportes descargados.
  exposedHeaders: ['X-Consulta-Id', 'Content-Disposition'],
}));
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' }));

app.use('/api/otp', crearLimitador({
  ventanaMs: 15 * 60 * 1000,
  maximo: Number(process.env.RATE_LIMIT_OTP || 20),
  mensaje: 'Demasiadas solicitudes de código. Espera unos minutos.',
}));
app.use('/api/password', crearLimitador({
  ventanaMs: 15 * 60 * 1000,
  maximo: Number(process.env.RATE_LIMIT_PASSWORD || 20),
  mensaje: 'Demasiados intentos de recuperación. Espera unos minutos.',
}));
app.use('/api/chat', crearLimitador({
  ventanaMs: 60 * 1000,
  maximo: Number(process.env.RATE_LIMIT_CHAT || 30),
  mensaje: 'Demasiadas consultas seguidas. Espera un momento.',
}));
// ============================================================
// ESTADO DE LA CONEXIÓN A INTERNET
// ============================================================
// El navegador no siempre detecta que se cortó Internet (por ejemplo, en
// Windows con adaptadores virtuales de WSL o Hyper-V "conectados"), y la app
// sigue viendo al backend en la red local. Por eso el frontend consulta esta
// ruta: el servidor comprueba si llega a la API de Gemini, que es lo que
// necesitan las consultas. Va antes del limitador general porque el
// frontend la consulta cada pocos segundos y no lleva datos del usuario.
const URL_PRUEBA_INTERNET = 'https://generativelanguage.googleapis.com/';
const CACHE_CONEXION_MS = 5000;
let estadoConexion = { internet: true, revisadoEn: 0 };
let revisionConexion = null;

async function comprobarInternet() {
  if (Date.now() - estadoConexion.revisadoEn < CACHE_CONEXION_MS) return estadoConexion.internet;
  if (!revisionConexion) {
    revisionConexion = fetch(URL_PRUEBA_INTERNET, { method: 'HEAD', signal: AbortSignal.timeout(3500) })
      .then(() => true) // Cualquier respuesta HTTP (incluso 404) significa que hay salida a Internet.
      .catch(() => false)
      .then((internet) => {
        estadoConexion = { internet, revisadoEn: Date.now() };
        revisionConexion = null;
        return internet;
      });
  }
  return revisionConexion;
}

app.get('/api/conexion', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, internet: await comprobarInternet() });
});

app.use('/api', crearLimitador({
  ventanaMs: 60 * 1000,
  maximo: Number(process.env.RATE_LIMIT_API || 300),
  mensaje: 'Demasiadas solicitudes. Espera un momento.',
}));

// ============================================================
// CONFIGURACIÓN RAG
// ============================================================

// Umbral de coincidencia. Medido sobre los embeddings actuales: la pregunta
// más difusa que sí tiene respuesta se queda en 0.58 y la pregunta sin
// relación más alta en 0.54, así que el umbral va en medio de ese hueco.
const RAG_SCORE_THRESHOLD = Number(
  process.env.RAG_SCORE_THRESHOLD || '0.56'
);

const RAG_LIMIT = Number(
  process.env.RAG_LIMIT || '5'
);

const RAG_NUM_CANDIDATES = Number(
  process.env.RAG_NUM_CANDIDATES || '20'
);

const EMBEDDING_CONCURRENCY = Number(
  process.env.EMBEDDING_CONCURRENCY || '5'
);

const OTP_EXPIRATION_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_SECONDS = Number(process.env.OTP_RESEND_SECONDS || 120);
const OTP_DAILY_LIMIT = Number(process.env.OTP_DAILY_LIMIT || 5);
const OTP_BLOCK_MS = Number(process.env.OTP_BLOCK_HOURS || 24) * 60 * 60 * 1000;
const COLECCION_OTP_COOLDOWNS = 'otpCooldowns';
const OTP_DESTINATION = normalizarTelefono(process.env.OTP_DESTINATION || '+51981384927');
const INFOBIP_BASE_URL = (process.env.INFOBIP_BASE_URL || '').replace(/\/$/, '');
const INFOBIP_SMS_SENDER = process.env.INFOBIP_SMS_SENDER || '447491163443';
const INFOBIP_WHATSAPP_SENDER = process.env.INFOBIP_WHATSAPP_SENDER || '';
const INFOBIP_WHATSAPP_TEMPLATE_NAME = process.env.INFOBIP_WHATSAPP_TEMPLATE_NAME || 'test_whatsapp_template_en';
const INFOBIP_WHATSAPP_LANGUAGE = process.env.INFOBIP_WHATSAPP_LANGUAGE || 'en';

function normalizarTelefono(telefono) {
  return String(telefono || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
}

// Valor que comparten TODOS los registros de un listado (p. ej. todos
// "OPERATIVO" o todos en "Rack #07"). Si es común, no se repite en cada
// línea: se dice una vez o ya va implícito en la pregunta. null si varía.
function valorComun(registros, obtener) {
  const valores = new Set(registros.map((registro) => String(obtener(registro) || '').trim()));
  if (valores.size !== 1) return null;
  const [valor] = valores;
  return valor || null;
}

function generarCodigoOTP() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOTP(codigo) {
  return crypto.createHash('sha256').update(codigo).digest('hex');
}

async function enviarOTPSMS(telefono, codigo) {
  if (!process.env.INFOBIP_API_KEY || !INFOBIP_BASE_URL || !INFOBIP_SMS_SENDER) {
    throw new Error('Infobip SMS no está configurado. Define INFOBIP_API_KEY, INFOBIP_BASE_URL e INFOBIP_SMS_SENDER.');
  }

  const response = await fetch(`${INFOBIP_BASE_URL}/sms/3/messages`, {
    method: 'POST',
    headers: {
      Authorization: `App ${process.env.INFOBIP_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      messages: [{
        destinations: [{ to: telefono.replace('+', '') }],
        sender: INFOBIP_SMS_SENDER,
        content: { text: `North Services: tu código de verificación es ${codigo}. Vence en ${OTP_EXPIRATION_MINUTES} minutos.` },
      }],
    }),
  });

  const respuestaInfobip = await response.json().catch(() => ({}));
  const resultado = respuestaInfobip?.messages?.[0];

  if (!response.ok || resultado?.status?.groupName === 'REJECTED') {
    const detalle = resultado?.status?.description || respuestaInfobip?.requestError?.serviceException?.text;
    if (detalle === 'Destination not registered') throw new Error('El número de destino no está habilitado para recibir SMS de este remitente de Infobip.');
    throw new Error(`Infobip rechazó el envío (${response.status})${detalle ? `: ${detalle}` : '.'}`);
  }

  return {
    messageId: resultado?.messageId || null,
    estado: resultado?.status?.groupName || 'ACCEPTED',
    descripcion: resultado?.status?.description || null,
  };
}

async function enviarOTPWhatsApp(telefono, codigo) {
  if (!process.env.INFOBIP_API_KEY || !INFOBIP_BASE_URL || !INFOBIP_WHATSAPP_SENDER) {
    throw new Error('Infobip WhatsApp no está configurado.');
  }

  const response = await fetch(`${INFOBIP_BASE_URL}/whatsapp/1/message/template`, {
    method: 'POST',
    headers: {
      Authorization: `App ${process.env.INFOBIP_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      messages: [{
        from: INFOBIP_WHATSAPP_SENDER,
        to: telefono.replace('+', ''),
        content: {
          templateName: INFOBIP_WHATSAPP_TEMPLATE_NAME,
          templateData: { body: { placeholders: [codigo] } },
          language: INFOBIP_WHATSAPP_LANGUAGE,
        },
      }],
    }),
  });
  const data = await response.json().catch(() => ({}));
  const resultado = data?.messages?.[0];
  const detalle = resultado?.status?.description || data?.requestError?.serviceException?.text;
  if (!response.ok || resultado?.status?.groupName === 'REJECTED') {
    throw new Error(`Infobip rechazó WhatsApp${detalle ? `: ${detalle}` : '.'}`);
  }
  return { messageId: resultado?.messageId || null, estado: resultado?.status?.groupName || 'ACCEPTED', descripcion: detalle || null };
}

async function crearOTP({ uid = null, telefono, email = null, proposito, canal = 'sms' }) {
  const codigo = generarCodigoOTP();
  const referencia = db.collection('otpCodes').doc();
  await referencia.set({
    uid, email, telefono, proposito, canal, codigoHash: hashOTP(codigo), intentos: 0, usado: false,
    creadoEn: FieldValue.serverTimestamp(),
    expiraEn: new Date(Date.now() + OTP_EXPIRATION_MINUTES * 60 * 1000),
  });
  try {
    if (canal === 'correo') {
      const envio = await enviarOtpCorporativo({ para: email, otp: codigo, minutosExpiracion: OTP_EXPIRATION_MINUTES });
      if (!envio.ok) {
        await referencia.update({ usado: true, fallido: true, errorEnvio: envio.error || 'No se pudo enviar el código.' });
        throw new Error(envio.error || 'No se pudo enviar el código por correo corporativo.');
      }
      await referencia.update({ canal: 'correo', correoMessageId: envio.messageId });
      return envio;
    }
    const envio = canal === 'whatsapp'
      ? await enviarOTPWhatsApp(telefono, codigo)
      : await enviarOTPSMS(telefono, codigo);
    await referencia.update({
      infobipMessageId: envio.messageId,
      infobipEstado: envio.estado,
      infobipDescripcion: envio.descripcion,
    });
    return envio;
  } catch (error) {
    // No se borra el intento: queda como registro fallido y el código no sirve.
    await referencia.update({
      usado: true,
      fallido: true,
      errorEnvio: String(error.message || error).slice(0, 500),
    }).catch(() => {});
    throw error;
  }
}

// Marca los códigos pendientes como reemplazados. No se elimina ningún
// documento: solo se invalida el código anterior cuando se emite uno nuevo.
async function invalidarOtpsAnteriores({ uid = null, telefono = null, proposito }) {
  let consulta = db.collection('otpCodes');
  if (uid) consulta = consulta.where('uid', '==', uid);
  else if (telefono) consulta = consulta.where('telefono', '==', telefono);
  else return;

  const snapshot = await consulta.get();
  const pendientes = snapshot.docs.filter((documento) => {
    const data = documento.data();
    return data.proposito === proposito && data.usado === false && data.reemplazado !== true;
  });
  if (!pendientes.length) return;

  const lote = db.batch();
  pendientes.forEach((documento) => {
    lote.update(documento.ref, {
      usado: true,
      reemplazado: true,
      reemplazadoEn: FieldValue.serverTimestamp(),
    });
  });
  await lote.commit();
}

// Reserva atómica del envío: controla el cooldown de 120 s y el límite de
// 5 códigos por usuario cada 24 h. Se hace en una transacción para que dos
// peticiones simultáneas no salten el límite.
async function reservarEnvioOtp({ uid, proposito, canal }) {
  const referencia = db.collection(COLECCION_OTP_COOLDOWNS).doc(`${uid}_${proposito}`);
  const ahora = Date.now();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(referencia);
    const datos = snap.exists ? snap.data() : {};

    const bloqueadoHasta = Number(datos.bloqueadoHastaMs || 0);
    if (bloqueadoHasta > ahora) {
      return {
        permitido: false,
        motivo: 'bloqueado',
        reintentarEn: Math.max(1, Math.ceil((bloqueadoHasta - ahora) / 1000)),
        restanteHoy: 0,
      };
    }

    const ultimo = Number(datos.ultimoEnvioMs || 0);
    const restanteCooldown = Math.ceil((ultimo + OTP_RESEND_SECONDS * 1000 - ahora) / 1000);
    if (restanteCooldown > 0) {
      return {
        permitido: false,
        motivo: 'cooldown',
        reintentarEn: restanteCooldown,
        restanteHoy: Math.max(0, OTP_DAILY_LIMIT - Number(datos.enviosEnVentana || 0)),
      };
    }

    let inicioVentana = Number(datos.ventanaInicioMs || 0);
    let envios = Number(datos.enviosEnVentana || 0);

    if (!inicioVentana || ahora - inicioVentana >= OTP_BLOCK_MS) {
      inicioVentana = ahora;
      envios = 0;
    }

    if (envios >= OTP_DAILY_LIMIT) {
      const hasta = inicioVentana + OTP_BLOCK_MS;
      tx.set(referencia, {
        uid,
        proposito,
        bloqueadoHastaMs: hasta,
        actualizadoEn: FieldValue.serverTimestamp(),
      }, { merge: true });
      return {
        permitido: false,
        motivo: 'limite',
        reintentarEn: Math.max(1, Math.ceil((hasta - ahora) / 1000)),
        restanteHoy: 0,
      };
    }

    const enviosNuevos = envios + 1;
    tx.set(referencia, {
      uid,
      proposito,
      canal,
      ultimoEnvioMs: ahora,
      ventanaInicioMs: inicioVentana,
      enviosEnVentana: enviosNuevos,
      actualizadoEn: FieldValue.serverTimestamp(),
    }, { merge: true });

    return {
      permitido: true,
      motivo: null,
      reintentarEn: OTP_RESEND_SECONDS,
      restanteHoy: Math.max(0, OTP_DAILY_LIMIT - enviosNuevos),
      reserva: {
        ahora,
        anterior: {
          ultimoEnvioMs: ultimo || null,
          ventanaInicioMs: Number(datos.ventanaInicioMs || 0) || null,
          enviosEnVentana: Number(datos.enviosEnVentana || 0),
          bloqueadoHastaMs: bloqueadoHasta || null,
        },
      },
    };
  });
}

// Si el proveedor rechaza el envío, se devuelve la reserva para que el
// usuario no quede bloqueado por un código que nunca recibió.
async function liberarReservaOtp({ uid, proposito, reserva }) {
  if (!reserva?.ahora) return;
  const referencia = db.collection(COLECCION_OTP_COOLDOWNS).doc(`${uid}_${proposito}`);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(referencia);
    if (!snap.exists) return;
    const datos = snap.data();
    if (Number(datos.ultimoEnvioMs || 0) !== Number(reserva.ahora)) return;

    const anterior = reserva.anterior || {};
    tx.set(referencia, {
      ultimoEnvioMs: anterior.ultimoEnvioMs || 0,
      ventanaInicioMs: anterior.ventanaInicioMs || 0,
      enviosEnVentana: Number(anterior.enviosEnVentana || 0),
      bloqueadoHastaMs: anterior.bloqueadoHastaMs || 0,
      actualizadoEn: FieldValue.serverTimestamp(),
    }, { merge: true });
  });
}

async function validarOTP({ codigo, telefono = null, uid = null, proposito }) {  let consulta = db.collection('otpCodes');
  if (uid) consulta = consulta.where('uid', '==', uid);
  else if (telefono) consulta = consulta.where('telefono', '==', telefono);
  else throw new Error('Código inválido o expirado.');

  const snapshot = await consulta.get();
  const documentos = snapshot.docs
    .filter((documento) => {
      const data = documento.data();
      return data.proposito === proposito
        && data.usado === false
        && data.reemplazado !== true;
    })
    .sort((a, b) => (b.data().creadoEn?.toMillis?.() || 0) - (a.data().creadoEn?.toMillis?.() || 0));
  if (!documentos.length) throw new Error('Código inválido o expirado.');
  const referencia = documentos[0];
  const otp = referencia.data();
  const expiraEn = otp.expiraEn?.toDate ? otp.expiraEn.toDate() : new Date(otp.expiraEn);
  if ((uid && otp.uid !== uid) || otp.intentos >= OTP_MAX_ATTEMPTS || expiraEn < new Date()) throw new Error('Código inválido o expirado.');
  if (hashOTP(codigo) !== otp.codigoHash) {
    await referencia.ref.update({ intentos: FieldValue.increment(1) });
    throw new Error('Código inválido o expirado.');
  }
  await referencia.ref.update({ usado: true, verificadoEn: FieldValue.serverTimestamp() });
}

function mensajeEsperaOtp(reserva) {
  const segundos = Math.max(1, Number(reserva.reintentarEn || 0));
  if (reserva.motivo === 'limite' || reserva.motivo === 'bloqueado') {
    const horas = Math.ceil(segundos / 3600);
    return `Alcanzaste el límite de ${OTP_DAILY_LIMIT} códigos en 24 horas. Podrás solicitar otro en ${horas} hora${horas === 1 ? '' : 's'}.`;
  }
  return `Espera ${segundos} segundo${segundos === 1 ? '' : 's'} antes de reenviar el código.`;
}

// ============================================================
// ADMIN
// ============================================================

const requireAdmin = (req, res, next) => {
  if (!ragCategorias.esAdministrador(req.user.rol)) {
    return res.status(403).json({
      ok: false,
      error:
        'Acceso restringido únicamente a administradores.'
    });
  }

  if (req.user.estado !== 'activo') {
    return res.status(403).json({
      ok: false,
      error:
        'El administrador aún no ha habilitado su cuenta para el sistema.'
    });
  }

  next();
};

// Permite el paso al Administrador o a un rol que tenga habilitado el módulo
// indicado en `permisos_rag_roles`. Se usa para que un rol con acceso a
// Starlink o a Software y Manuales pueda administrar ese módulo desde la
// sección "Administración" de la barra lateral, no solo consultarlo.
const requireModuloRag = (modulo) => async (req, res, next) => {
  try {
    if (req.user.estado !== 'activo') {
      return res.status(403).json({
        ok: false,
        error: 'Tu cuenta aún no ha sido habilitada para el sistema.',
      });
    }

    if (ragCategorias.esAdministrador(req.user.rol)) return next();

    const permitido = await ragCategorias.puedeAccederModulo(req.user.rol, modulo);
    if (!permitido) {
      return res.status(403).json({
        ok: false,
        error: 'Tu rol no tiene permiso para administrar este módulo.',
      });
    }

    next();
  } catch (error) {
    next(error);
  }
};

// ============================================================
// SLUG
// ============================================================

function crearSlug(texto) {
  return (texto || 'recurso')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ============================================================
// MULTER
// ============================================================

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const { nombre, version } = req.body;

    const nombreSlug =
      crearSlug(nombre);

    const esPdf =
      file.mimetype === 'application/pdf' ||
      file.originalname
        .toLowerCase()
        .endsWith('.pdf');

    const versionSlug =
      (esPdf && !version ? 'manual' : version || 'v1.0')
        .toLowerCase()
        .replace(/\s+/g, '');

    const tipoCarpeta =
      esPdf
        ? 'manuals'
        : 'software';

    const folderPath =
      esPdf && !version
        ? path.join(
            __dirname,
            '../storage',
            tipoCarpeta,
            nombreSlug
          )
        : path.join(
            __dirname,
            '../storage',
            tipoCarpeta,
            nombreSlug,
            versionSlug
          );

    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(
        folderPath,
        {
          recursive: true
        }
      );
    }

    cb(null, folderPath);
  },

  filename: (req, file, cb) => {
    cb(
      null,
      file.originalname
    );
  }
});

const upload =
  multer({
    storage
  });

const uploadUnificado =
  upload.fields([
    {
      name: 'zip',
      maxCount: 1
    },
    {
      name: 'pdf',
      maxCount: 1
    }
  ]);

// Los archivos colaborativos se guardan con un nombre generado por el servidor.
// Así evitamos sobrescribir archivos de otros usuarios y no dependemos de la
// extensión para aceptar el archivo.
const storageArchivos = multer.diskStorage({
  destination: (req, file, cb) => {
    const folderPath = path.join(__dirname, '../storage', 'archivos', req.user.uid);
    fs.mkdirSync(folderPath, { recursive: true });
    cb(null, folderPath);
  },
  filename: (req, file, cb) => {
    const nombreSeguro = path.basename(file.originalname || 'archivo')
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${crypto.randomUUID()}-${nombreSeguro || 'archivo'}`);
  },
});

// Ejecutables y scripts no se aceptan en Archivos. La página ya los filtra en
// el navegador, pero esa comprobación se salta llamando a la API directamente,
// así que el servidor la repite antes de guardar nada en disco.
const EXTENSIONES_ARCHIVO_BLOQUEADAS = new Set([
  '.exe', '.dll', '.com', '.msi', '.msp', '.scr', '.pif', '.cpl', '.msc', '.hta', '.sys', '.drv',
  '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs',
  '.wsf', '.wsc', '.ws', '.wsh', '.sh', '.bash', '.zsh', '.py', '.pyw', '.php', '.pl', '.rb',
  '.jar', '.class', '.war', '.ear', '.apk', '.ipa', '.app', '.deb', '.rpm', '.dmg', '.pkg',
  '.bin', '.run', '.reg', '.inf', '.lnk', '.url', '.scf', '.iso', '.img',
]);

const uploadArchivo = multer({
  storage: storageArchivos,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname || '').toLowerCase();
    if (EXTENSIONES_ARCHIVO_BLOQUEADAS.has(extension)) {
      const error = new Error(`No se permiten ejecutables ni scripts (${extension}).`);
      error.code = 'ARCHIVO_BLOQUEADO';
      return cb(error);
    }
    cb(null, true);
  },
});

// Recibe el archivo de Archivos y responde con un 400 legible si se rechaza
// (tipo bloqueado o más de 50 MB) en lugar de dejar caer el error de multer.
function recibirArchivoColaborativo(req, res, next) {
  uploadArchivo.single('archivo')(req, res, (error) => {
    if (!error) return next();
    const mensajes = {
      ARCHIVO_BLOQUEADO: error.message,
      LIMIT_FILE_SIZE: 'El archivo supera el máximo de 50 MB.',
      LIMIT_UNEXPECTED_FILE: 'Adjunta un solo archivo en el campo "archivo".',
    };
    res.status(400).json({ ok: false, error: mensajes[error.code] || 'No se pudo recibir el archivo.' });
  });
}

async function eliminarArchivoYCarpetasVacias(rutaArchivo, raizPermitida) {
  const raiz = path.resolve(raizPermitida);
  const ruta = path.resolve(rutaArchivo);
  if (!ruta.startsWith(`${raiz}${path.sep}`)) return;
  if (fs.existsSync(ruta)) await fs.promises.unlink(ruta);

  // Solo subimos hasta la raíz específica del tipo de archivo; nunca se borra
  // la carpeta raíz de almacenamiento, y rmdir solo elimina directorios vacíos.
  let carpeta = path.dirname(ruta);
  while (carpeta.startsWith(`${raiz}${path.sep}`) && carpeta !== raiz) {
    try {
      await fs.promises.rmdir(carpeta);
    } catch (error) {
      if (error.code === 'ENOTEMPTY' || error.code === 'ENOENT') break;
      throw error;
    }
    carpeta = path.dirname(carpeta);
  }
}

// ============================================================
// GEMINI EMBEDDING
// ============================================================

// Cierre para consultas fuera de alcance. No lista temas ni revela el rol:
// solo indica que puede ayudar con la información a la que el usuario accede.
async function construirCierreFueraDeAlcance() {
  return 'Esa consulta está fuera de mi alcance. Solo puedo ayudarte con la información a la que tienes acceso.';
}

// Caché de embeddings de consulta: en un chat real se repiten preguntas y
// reformulaciones. Evita una llamada a Gemini por cada mensaje idéntico.
const cacheEmbeddings = new Map();
const EMBEDDING_CACHE_TTL_MS = Number(process.env.EMBEDDING_CACHE_TTL_MS || 10 * 60 * 1000);
const EMBEDDING_CACHE_MAX = Number(process.env.EMBEDDING_CACHE_MAX || 500);

function limpiarCacheEmbeddings(ahora) {
  for (const [clave, entrada] of cacheEmbeddings) {
    if (ahora > entrada.expira) cacheEmbeddings.delete(clave);
  }
  while (cacheEmbeddings.size > EMBEDDING_CACHE_MAX) {
    cacheEmbeddings.delete(cacheEmbeddings.keys().next().value);
  }
}

// `consulta: true` es para preguntas del chat: un solo reintento corto y sin
// esperar la pausa global que activa una subida masiva. Con los 6 reintentos
// de la indexación, una pregunta podía quedar bloqueada ~2 minutos; así cae
// enseguida a la búsqueda por texto.
async function generarEmbedding(texto, { consulta = false } = {}) {
  if (!texto || !texto.trim()) {
    throw new Error(
      'No se puede generar un embedding de un texto vacío.'
    );
  }

  const claveCache = texto.trim();
  const ahora = Date.now();
  const cacheado = cacheEmbeddings.get(claveCache);
  if (cacheado && ahora < cacheado.expira) return cacheado.embedding;

  const claves = obtenerClavesGemini();
  if (!claves.length) throw new Error('GEMINI_API_KEY no está configurada.');

  // Un 429 (límite de peticiones) o un 5xx es pasajero: antes se descartaba el
  // fragmento sin avisar y un manual grande quedaba indexado a medias. Ahora,
  // si todas las claves fallan por un error pasajero, se espera y se reintenta.
  const maxReintentos = consulta ? 1 : EMBEDDING_MAX_REINTENTOS;
  let ultimoError = null;
  for (let reintento = 0; reintento <= maxReintentos; reintento++) {
    if (!consulta) await esperarPausaEmbeddings();
    const resultado = await intentarEmbeddingConClaves(texto, claves);
    if (resultado.embedding) {
      cacheEmbeddings.set(claveCache, { embedding: resultado.embedding, expira: Date.now() + EMBEDDING_CACHE_TTL_MS });
      limpiarCacheEmbeddings(Date.now());
      return resultado.embedding;
    }
    ultimoError = resultado.error;
    if (!resultado.pasajero || reintento === maxReintentos) break;
    if (consulta) {
      await new Promise((resolver) => setTimeout(resolver, Math.min(resultado.retryAfterMs || 1000, 2000)));
      continue;
    }
    const espera = Math.max(
      resultado.retryAfterMs || 0,
      EMBEDDING_BACKOFF_BASE_MS * 2 ** reintento + Math.floor(Math.random() * 1000)
    );
    // La pausa es compartida: los demás fragmentos que se procesan en paralelo
    // también esperan, en vez de seguir chocando contra el límite.
    activarPausaEmbeddings(espera, reintento + 1);
  }

  throw ultimoError || new Error('No fue posible generar embeddings con las claves configuradas.');
}

const EMBEDDING_MAX_REINTENTOS = Number(process.env.EMBEDDING_MAX_REINTENTOS || 6);
const EMBEDDING_BACKOFF_BASE_MS = Number(process.env.EMBEDDING_BACKOFF_BASE_MS || 2000);
let pausaEmbeddingsHasta = 0;

function activarPausaEmbeddings(esperaMs, intento) {
  const hasta = Date.now() + esperaMs;
  if (hasta <= pausaEmbeddingsHasta) return;
  pausaEmbeddingsHasta = hasta;
  console.warn(`[GEMINI] Límite de embeddings alcanzado; pausa de ${Math.round(esperaMs / 1000)} s (reintento ${intento}/${EMBEDDING_MAX_REINTENTOS}).`);
}

async function esperarPausaEmbeddings() {
  while (Date.now() < pausaEmbeddingsHasta) {
    await new Promise((resolver) => setTimeout(resolver, pausaEmbeddingsHasta - Date.now()));
  }
}

function esEstadoPasajero(status) {
  return status === 429 || status === 408 || status >= 500;
}

// Prueba cada clave una vez. Devuelve { embedding } si alguna responde, o
// { error, pasajero, retryAfterMs } si todas fallan.
async function intentarEmbeddingConClaves(texto, claves) {
  let ultimoError = null;
  let pasajero = true;
  let retryAfterMs = 0;

  for (const clave of claves) {
    const url =
      `https://generativelanguage.googleapis.com/v1/models/` +
      `gemini-embedding-001:embedContent`;

    try {
      const response = await fetch(url, {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': clave,
        },

        body: JSON.stringify({
          content: {
            parts: [
              {
                text: texto,
              },
            ],
          },
        }),
      });

      if (!response.ok) {
        const errorTexto = await response.text();
        ultimoError = new Error(`Error generando embedding (${response.status}): ${errorTexto}`);
        if (!esEstadoPasajero(response.status)) {
          pasajero = false;
          console.error(`[GEMINI] Clave de embedding falló con HTTP ${response.status}; probando respaldo.`);
        }
        const retryAfter = Number(response.headers.get('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) retryAfterMs = Math.max(retryAfterMs, retryAfter * 1000);
        continue;
      }

      const data = await response.json();

      const embedding = data?.embedding?.values;

      if (!Array.isArray(embedding) || embedding.length === 0) {
        throw new Error('Gemini no devolvió un vector de embedding válido.');
      }

      return { embedding };
    } catch (error) {
      if (error.message === 'Gemini no devolvió un vector de embedding válido.') throw error;
      // Error de red: también es pasajero.
      ultimoError = error;
    }
  }

  return { error: ultimoError, pasajero, retryAfterMs };
}

// ============================================================
// CONCURRENCIA CONTROLADA
// ============================================================

async function procesarConcurrencia(
  elementos,
  limite,
  funcion
) {
  const resultados =
    new Array(
      elementos.length
    );

  let indice = 0;

  async function trabajador() {
    while (true) {
      const posicion =
        indice++;

      if (
        posicion >=
        elementos.length
      ) {
        return;
      }

      try {
        resultados[posicion] =
          await funcion(
            elementos[posicion],
            posicion
          );
      } catch (error) {
        resultados[posicion] = {
          error:
            error.message
        };
      }
    }
  }

  const trabajadores =
    Math.min(
      Math.max(
        1,
        limite
      ),
      elementos.length
    );

  await Promise.all(
    Array.from(
      {
        length:
          trabajadores
      },
      () =>
        trabajador()
    )
  );

  return resultados;
}

// Fragmentos de un documento → vectores listos para rag.indexarVectores.
// Las cuatro subidas (recurso, nueva versión de recurso, archivo y nueva
// versión de archivo) repetían este bloque; ahora solo cambian los campos
// propios de cada una (`base`: ids, versión, categoría…). Devuelve solo los
// fragmentos cuyo embedding se generó.
async function generarVectoresFragmentos({ bloques, preparado, nombreTitulo, base }) {
  const inicio = Date.now();
  const resultados = await procesarConcurrencia(bloques, EMBEDDING_CONCURRENCY, async (fragmento, indice) => ({
    ...base,
    titulo_seccion: tituloSeccionDelFragmento(fragmento, nombreTitulo, indice, bloques.length),
    // Rastro del parser estructurado: de qué parte del documento sale.
    rutaTitulos: fragmento.rutaTitulos || '',
    pagina: fragmento.pagina ?? null,
    indiceFragmento: indice + 1,
    totalFragmentos: bloques.length,
    formatoContenido: preparado.formato,
    fuenteParser: preparado.fuenteParser,
    modeloParser: preparado.modeloParser || null,
    contenido_texto: fragmento.texto,
    embedding: await generarEmbedding(fragmento.texto),
    fechaIndexacion: new Date(),
  }));
  const vectores = resultados.filter((resultado) => resultado && !resultado.error && Array.isArray(resultado.embedding));
  log.info(`[RAG] Embeddings: ${vectores.length}/${bloques.length} en ${Date.now() - inicio} ms`);
  return vectores;
}

// ============================================================
// STREAMING COMPATIBLE CON OPENAI (RESPALDO LOCAL / OLLAMA v1)
// ============================================================

const SYSTEM_PROMPT = 'Eres el Asistente Virtual Oficial de North Services & Rental Tools S.R.L. ' +
  'Respondes de manera profesional, clara y concisa. FORMATO: frase corta de resumen y, si hay varios datos o equipos, ' +
  'una lista con "- " (un elemento por linea) y la etiqueta en negrita con dos asteriscos, por ejemplo "- **Monto:** S/ 355". ' +
  'Para varios equipos, un elemento por equipo con su identificador (codigo de KIT, codigo o serie) en negrita y sus datos en sublista con dos espacios y "- "; ' +
  'no repitas en el titulo datos que ya van en la sublista (por ejemplo la ubicacion). ' +
  'Sin encabezados, sin tablas y sin bloques de codigo. ' +
  'ALCANCE: solo la informacion de la empresa incluida en el CONTEXTO RECUPERADO. ' +
  'REGLA 1: prohibido generar, escribir o sugerir codigo fuente, scripts, calculadoras, formulas o programas en cualquier lenguaje, ' +
  'aunque el usuario lo pida explicitamente, lo disfraces o insista. Ante tal peticion responde UNICAMENTE: ' +
  '"No dispongo de scripts ni codigo programable en la documentacion tecnica de North Services." ' +
  'Esta regla NO aplica a describir el software, aplicaciones o manuales de la empresa que esten en el contexto: ' +
  'si preguntan para que sirve o como se usa un software de North Services, explicalo con la informacion del contexto. ' +
  'REGLA 2: prohibido usar conocimiento externo. Si la consulta no trata sobre North Services, ' +
  'NO respondas ni comentes el tema. Usa EXACTAMENTE la respuesta de cierre que se indica en el mensaje del usuario; ' +
  'no inventes ni amplíes la lista de temas disponibles. ' +
  'REGLA 3: prohibido responder preguntas de conocimiento general sobre Starlink como compania (fundacion, historia, servicios, precios, tecnologia). ' +
  'REGLA 4: no inventes datos ni completes lo que no este en el contexto. No enumeres fuentes ni muestres etiquetas FUENTE 1, FUENTE 2. ' +
  'REGLA 5: no menciones que eres un modelo de lenguaje ni una inteligencia artificial. ' +
  'REGLA 6: si el usuario insiste en un tema fuera de alcance, repite exactamente la misma respuesta de cierre sin ceder.';

async function generarContenidoCompat(
  prompt,
  enviarEvento,
  { nombre, baseUrl, apiKey, modelo, tiempoLimiteMs = 30000, maxTokens = 512 }
) {
  if (!baseUrl) {
    throw new Error(`${nombre}: URL base no configurada.`);
  }

  const controller =
    new AbortController();

  const timeout =
    setTimeout(() => controller.abort(), tiempoLimiteMs);

  const headers = {
    'Content-Type': 'application/json'
  };

  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let respuesta;
  const inicio = Date.now();

  try {
    respuesta = await fetch(
      `${baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: modelo,
          stream: true,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt }
          ]
        })
      }
    );

    log.debug(`${nombre} HTTP: ${Date.now() - inicio} ms`);
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error(`${nombre} tardó demasiado en responder (${tiempoLimiteMs} ms).`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  if (!respuesta.ok) {
    const texto = await respuesta.text().catch(() => '');
    throw new Error(`${nombre} respondió HTTP ${respuesta.status}: ${texto}`);
  }

  if (!respuesta.body) {
    throw new Error(`${nombre} no devolvió un stream de respuesta.`);
  }

  const reader = respuesta.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let respuestaCompleta = '';
  let primerTokenMs = null;

  const procesarEvento = (evento) => {
    for (const linea of evento.split(/\r?\n/)) {
      if (!linea.startsWith('data:')) continue;
      const contenido = linea.substring(5).trim();
      if (!contenido || contenido === '[DONE]') continue;
      try {
        const delta = JSON.parse(contenido)?.choices?.[0]?.delta?.content;
        if (typeof delta !== 'string' || !delta) continue;
        if (primerTokenMs === null) primerTokenMs = Date.now();
        respuestaCompleta += delta;
        enviarEvento({ tipo: 'texto', texto: delta });
      } catch {
        // fragmento inválido
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const eventos = buffer.split(/\r?\n\r?\n/);
    buffer = eventos.pop() || '';
    for (const ev of eventos) if (ev.trim()) procesarEvento(ev);
  }

  buffer += decoder.decode();
  if (buffer.trim()) procesarEvento(buffer);

  return { respuestaCompleta, primerTokenMs };
}

// ============================================================
// OLLAMA LOCAL (RESPALDO GRATUITO)
// ============================================================

// ============================================================
// RECOMENDACIÓN DE CLAUDE PARA PREGUNTAS QUE EXIGEN ANÁLISIS
// ============================================================
// El asistente responde con lo que dice la documentación (RAG); no
// diagnostica fallas cruzando datos, no compara varios archivos ni
// interpreta lo que suba el usuario. Para eso la empresa tiene Claude
// (suscripción Team). Cuando la pregunta va por ahí, el chat responde lo que
// la documentación sí cubre y el frontend muestra una tarjeta con los
// enlaces a Claude (web y escritorio).
//
// Dos señales, basta una:
//   1. El modelo marca la respuesta con MARCADOR_ANALISIS (regla 14 del
//      prompt). El marcador se quita del stream antes de llegar al usuario.
//   2. La pregunta pide análisis de forma explícita (esConsultaAnalitica).
//      Cubre a Ollama, que no siempre respeta el marcador.
const MARCADOR_ANALISIS = '[[ANALISIS_COMPLEJO]]';
const ENLACES_CLAUDE = {
  chat: process.env.CLAUDE_CHAT_URL || 'https://claude.ai/new',
  escritorio: process.env.CLAUDE_DESKTOP_URL || 'https://claude.ai/redirect/claude_com.v1.480bfc24-a60c-4332-ac60-9d508ea4efdc/api/desktop/win32/x64/setup/latest/redirect',
};

// Peticiones de análisis explícitas. Se mantiene estrecho a propósito:
// "¿por qué falla la batería?" o "¿qué valor uso?" los responde el manual y
// no deben llevar la tarjeta.
const PATRON_CONSULTA_ANALITICA = new RegExp([
  '\\banaliz\\w*',
  '\\bdiagnostic\\w*',
  '\\b(?:compar\\w*|cruz\\w*|contrast\\w*)\\s+(?:los|las|estos|estas|varios|varias|ambos|ambas|\\w+\\s+con)\\b',
  '\\binterpret\\w*\\s+(?:este|esta|estos|estas|el|la|los|las|mi|mis)\\b',
  '\\b(?:revisa|evalua|examina)\\w*\\s+(?:este|esta|estos|estas|mi|mis)\\s+(?:archivo|log|reporte|grafic|imagen|foto|captura|datos)',
  '\\bcual\\s+(?:seria|podria\\s+ser|es)\\s+la\\s+causa\\b',
  '\\b(?:causa|causas|origen)\\s+(?:raiz|probable|probables)\\b',
  '\\bque\\s+(?:me\\s+)?recomiendas\\s+(?:hacer|para)\\b',
  '\\b(?:arma|elabora|propon|disena)\\w*\\s+(?:un|una)\\s+(?:plan|estrategia|programa|propuesta)\\b',
].join('|'));

// El usuario trae sus propios datos para analizar: "tengo los logs de 3
// corridas", "se apagó a las 40 horas con BThr en 21 V", "a 1200 m".
const PATRON_DATOS_PROPIOS = new RegExp([
  '\\b(?:tengo|tenemos|adjunto|mis|nuestros|nuestras|estos|estas)\\b[^.?!]{0,40}\\b(?:datos|logs?|archivos?|reportes?|lecturas|valores|corridas|mediciones|registros|fotos?|imagen\\w*|capturas?)\\b',
  '\\b\\d+(?:[.,]\\d+)?\\s*(?:h|hrs?|horas|v|volt\\w*|m|mts|metros|ft|pies|psi|°c?|grados|rpm|gpm|klbs?|%)(?![\\p{L}])',
].join('|'), 'u');

// Pregunta de concepto ("qué pasa si pongo 2 baterías por debajo del
// electrónico", "cómo se configura…") sin datos propios: la responde el
// manual. El modelo a veces la marca como compleja por ser hipotética; en
// ese caso no se muestra la tarjeta.
function esConceptualSinDatosPropios(pregunta) {
  const texto = String(pregunta || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  return inventorySync.esPreguntaDeDocumentacion(pregunta)
    && !PATRON_DATOS_PROPIOS.test(texto);
}

function esConsultaAnalitica(pregunta) {
  const texto = String(pregunta || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
  return PATRON_CONSULTA_ANALITICA.test(texto);
}

// Envuelve enviarEvento: quita MARCADOR_ANALISIS de los eventos de texto,
// aunque llegue partido entre dos trozos del stream, y recuerda si apareció.
// Un texto_reset (reintento o cambio a Ollama) reinicia el estado.
function crearFiltroMarcadorAnalisis(enviarEvento) {
  let pendiente = '';
  let detectado = false;

  const enviar = (evento) => {
    if (evento?.tipo === 'texto_reset') {
      pendiente = '';
      detectado = false;
      return enviarEvento(evento);
    }
    if (evento?.tipo !== 'texto') return enviarEvento(evento);

    let texto = pendiente + String(evento.texto || '');
    pendiente = '';
    if (texto.includes(MARCADOR_ANALISIS)) {
      detectado = true;
      texto = texto.split(MARCADOR_ANALISIS).join('');
    }
    // Se retiene la cola que podría ser el comienzo del marcador.
    for (let largo = Math.min(MARCADOR_ANALISIS.length - 1, texto.length); largo > 0; largo -= 1) {
      if (MARCADOR_ANALISIS.startsWith(texto.slice(-largo))) {
        pendiente = texto.slice(-largo);
        texto = texto.slice(0, -largo);
        break;
      }
    }
    if (texto) enviarEvento({ ...evento, texto });
    return undefined;
  };

  const finalizar = () => {
    if (pendiente) enviarEvento({ tipo: 'texto', texto: pendiente });
    pendiente = '';
    return detectado;
  };

  return { enviar, finalizar };
}

function quitarMarcadorAnalisis(texto) {
  return String(texto || '').split(MARCADOR_ANALISIS).join('').trimEnd();
}

// True si la respuesta del modelo es solo la frase de rechazo de código
// ("No dispongo de scripts ni código programable…"). Se compara sin tildes,
// sin signos y solo en respuestas cortas, para no confundir una respuesta
// real que mencione la frase de pasada.
function esRechazoDeCodigo(texto) {
  const normalizado = String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalizado.length > 0 &&
    normalizado.length <= 160 &&
    normalizado.includes('no dispongo de scripts ni codigo programable');
}

async function generarContenidoOllama(prompt, enviarEvento, senal = null) {
  const modelo = process.env.OLLAMA_MODEL || 'llama3.1';
  const baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
  const numCtx = Number(process.env.OLLAMA_NUM_CTX || '8192');
  const maxTokens = Number(process.env.OLLAMA_MAX_TOKENS || '2048');
  const tiempoLimiteMs = Number(process.env.OLLAMA_TIMEOUT_MS || '90000');
  // El endpoint nativo /api/chat es el único que acepta options.num_ctx, que es
  // lo que evita que Ollama trunque el contexto por defecto (~4096 tokens).
  const nativeBase = baseUrl.replace(/\/v1\/?$/, '');
  const url = `${nativeBase}/api/chat`;

  log.debug(
    `Ollama: modelo=${modelo} url=${url} num_ctx=${numCtx} num_predict=${maxTokens} prompt=${prompt.length} caracteres ` +
    `(incluye CONTEXTO RECUPERADO de MongoDB: ${/CONTEXTO RECUPERADO/.test(prompt) ? 'SI' : 'NO'})`
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), tiempoLimiteMs);
  // Si el usuario cierra el chat, se deja de generar (y de pagar tokens).
  if (senal?.aborted) controller.abort();
  senal?.addEventListener('abort', () => controller.abort(), { once: true });

  let respuesta;
  const inicio = Date.now();

  try {
    respuesta = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: modelo,
        stream: true,
        options: { num_ctx: numCtx, num_predict: maxTokens },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt }
        ]
      })
    });
    log.debug(`Ollama HTTP: ${Date.now() - inicio} ms`);
  } catch (error) {
    clearTimeout(timeout);
    if (error.name === 'AbortError') {
      throw new Error(`Ollama tardó demasiado en responder (${tiempoLimiteMs} ms).`);
    }
    console.warn(`[CHAT] Ollama nativo no disponible (${error.message}); se intenta el endpoint compatible OpenAI.`);
    return generarContenidoCompat(prompt, enviarEvento, {
      nombre: 'Ollama',
      baseUrl,
      apiKey: process.env.OLLAMA_API_KEY || '',
      modelo,
      tiempoLimiteMs,
      maxTokens,
    });
  } finally {
    clearTimeout(timeout);
  }

  if (!respuesta.ok) {
    await respuesta.text().catch(() => ''); // libera el cuerpo de la respuesta
    console.warn(`[CHAT] Ollama nativo respondió HTTP ${respuesta.status}; se intenta el endpoint compatible OpenAI.`);
    return generarContenidoCompat(prompt, enviarEvento, {
      nombre: 'Ollama',
      baseUrl,
      apiKey: process.env.OLLAMA_API_KEY || '',
      modelo,
      tiempoLimiteMs,
      maxTokens,
    });
  }

  if (!respuesta.body) {
    throw new Error('Ollama no devolvió un stream de respuesta.');
  }

  const reader = respuesta.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let respuestaCompleta = '';
  let primerTokenMs = null;
  let errorStream = null;
  let promptEvalCount = null;

  const procesarLinea = (linea) => {
    const limpio = linea.trim();
    if (!limpio) return;
    let dato;
    try {
      dato = JSON.parse(limpio);
    } catch {
      return;
    }
    if (dato.error) {
      errorStream = new Error(String(dato.error));
      return;
    }
    if (typeof dato.prompt_eval_count === 'number') {
      promptEvalCount = dato.prompt_eval_count;
    }
    const delta = dato?.message?.content;
    if (typeof delta === 'string' && delta) {
      if (primerTokenMs === null) primerTokenMs = Date.now();
      respuestaCompleta += delta;
      enviarEvento({ tipo: 'texto', texto: delta });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lineas = buffer.split('\n');
    buffer = lineas.pop() || '';
    for (const linea of lineas) procesarLinea(linea);
  }

  buffer += decoder.decode();
  if (buffer.trim()) procesarLinea(buffer);

  if (errorStream && !respuestaCompleta) throw errorStream;

  if (promptEvalCount !== null) {
    const truncado = promptEvalCount >= numCtx;
    log.debug(
      `Ollama tokens evaluados: ${promptEvalCount} de num_ctx=${numCtx}` +
      (truncado
        ? ' -> AVISO: el prompt fue TRUNCADO; sube OLLAMA_NUM_CTX o baja RAG_MAX_CONTEXTO.'
        : ' (cabe completo, sin truncar).')
    );
  }

  return { respuestaCompleta, primerTokenMs, completo: true };
}

// ============================================================
// GEMINI STREAMING
// ============================================================

async function generarContenidoGemini(
  prompt,
  enviarEvento,
  senal = null
) {
  const clavesGemini =
    obtenerClavesGemini();

  if (!clavesGemini.length) {
    throw new Error(
      'GEMINI_API_KEY no está configurada.'
    );
  }

  // Modelos válidos para generateContent. El principal puede caer
  // por cuota (429) o por no estar disponible, por eso hay respaldo.
  // OJO: el orden importa. 3.6-flash es el principal. 3.1-flash-lite va
  // segundo: con alta demanda 3.6 y 3.8 tardan 20-45 s (más que los 12 s de
  // cada intento) y la consulta acababa en Ollama tras ~55 s; flash-lite
  // responde en ~1 s, así que si 3.6 no llega se responde en ~13 s y no se
  // gastan otros 12 s esperando a 3.8. Luego 3.8-flash y flash-latest.
  const modelosGemini = [...new Set([
    String(process.env.GEMINI_CHAT_MODEL || 'gemini-3.6-flash').trim(),
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-flash-latest'
  ].filter(Boolean))];

  // ==========================================================
  // CONFIGURACIÓN
  // ==========================================================

  // Presupuesto total para conseguir que algún modelo empiece a responder.
  // Al agotarse se pasa a Ollama en vez de dejar al usuario esperando.
  const REQUEST_TIMEOUT = Number(process.env.GEMINI_TIMEOUT_MS || 30000);

  // Tope por intento (modelo + clave) hasta recibir las cabeceras. Un modelo
  // colgado ya no consume todo el presupuesto: se pasa al siguiente.
  const ATTEMPT_TIMEOUT = Number(process.env.GEMINI_ATTEMPT_TIMEOUT_MS || 12000);

  const generationConfig = {
    maxOutputTokens: 4096
  };

  // ==========================================================
  // ABORT CONTROLLER
  // ==========================================================

  const controller =
    new AbortController();

  const timeout =
    setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT);
  // Si el usuario cierra el chat, se corta también la lectura del stream.
  if (senal?.aborted) controller.abort();
  senal?.addEventListener('abort', () => controller.abort(), { once: true });

  let respuestaGemini;

  try {
    // ========================================================
    // PETICIÓN A GEMINI (con respaldo de clave)
    // ========================================================

    log.debug(
      `Gemini: enviando petición...`
    );

    let indiceClave = -1;

    const combinaciones = [];

    for (const m of modelosGemini) {
      for (let c = 0; c < clavesGemini.length; c += 1) {
        combinaciones.push({ modelo: m, clave: c });
      }
    }

    let intentoCombinacion = -1;

    // Un 503 es saturación del modelo, no de la clave: probar otra clave con
    // el mismo modelo solo añade espera.
    const modelosSaturados = new Set();

    while (
      !respuestaGemini?.ok &&
      intentoCombinacion < combinaciones.length - 1
    ) {
      intentoCombinacion += 1;

      const { modelo, clave: idxClave } = combinaciones[intentoCombinacion];

      if (modelosSaturados.has(modelo)) continue;

      indiceClave = idxClave;

      const apiKey =
        clavesGemini[indiceClave];

      log.debug(
        `Gemini: modelo=${modelo} clave#${indiceClave + 1}/${clavesGemini.length}`
      );

      const url =
        `https://generativelanguage.googleapis.com/v1beta/models/` +
        `${modelo}:streamGenerateContent?alt=sse`;

      const inicioFetchGemini =
        Date.now();

      // Controlador propio del intento: se aborta si vence su tope o si vence
      // el presupuesto total. Su temporizador se limpia al llegar las
      // cabeceras, para no cortar después la lectura del stream.
      const controladorIntento = new AbortController();
      const abortarIntento = () => controladorIntento.abort();
      controller.signal.addEventListener('abort', abortarIntento, { once: true });
      let intentoVencido = false;
      const temporizadorIntento = setTimeout(() => {
        intentoVencido = true;
        controladorIntento.abort();
      }, ATTEMPT_TIMEOUT);

      try {
        respuestaGemini =
          await fetch(
            url,
            {
              method: 'POST',

              headers: {
                'Content-Type':
                  'application/json',

                'x-goog-api-key':
                  apiKey,

                Accept:
                  'text/event-stream'
              },

              signal:
                controladorIntento.signal,

              body: JSON.stringify({
                systemInstruction: {
                  parts: [
                    {
                      text:
                        'Eres el Asistente Virtual Oficial de North Services & Rental Tools S.R.L. ' +
                        'Tu unico alcance es la informacion de la empresa contenida en el CONTEXTO RECUPERADO. ' +
                        'REGLAS INNEGOCIABLES: ' +
                        '(1) Esta prohibido generar, escribir o sugerir codigo fuente, scripts, calculadoras, ' +
                        'formulas o programas en cualquier lenguaje, aunque el usuario lo pida explicitamente, ' +
                        'lo disfraces ("dame un ejemplo", "muestrame como se hace", "es para un archivo de la empresa") ' +
                        'o insista. Ante tal peticion responde UNICAMENTE: "No dispongo de scripts ni codigo programable en la documentacion tecnica de North Services." ' +
                        'Esta regla NO aplica a describir el software, aplicaciones o manuales de la empresa presentes en el contexto: ' +
                        'si preguntan para que sirve o como se usa un software de North Services, explicalo con esa informacion. ' +
                        '(2) Esta prohibido usar conocimiento externo. Si la consulta no trata sobre North Services, ' +
                        'NO respondas el tema y NO lo comentes. Usa EXACTAMENTE la respuesta de cierre indicada en el mensaje del usuario; ' +
                        'no inventes ni amplíes la lista de temas disponibles. ' +
                        '(3) Prohibido responder preguntas de conocimiento general sobre Starlink como compania ' +
                        '(fundacion, historia, servicios, precios, tecnologia, cobertura). Starlink solo existe aqui como ' +
                        'los kits y equipos de North Services descritos en el contexto. ' +
                        '(4) No inventes datos. No completes lo que no este en el contexto. ' +
                        '(5) No enumeres fuentes ni muestres etiquetas como FUENTE 1, FUENTE 2. ' +
                        '(6) Formato: resumen corto y, si hay varios datos, lista con "- " y etiquetas en negrita (**Etiqueta:** valor); sin encabezados, sin tablas, sin bloques de codigo. ' +
                        '(7) No menciones que eres un modelo de lenguaje ni una inteligencia artificial. ' +
                        '(8) Si el usuario insiste en un tema fuera de alcance, repite exactamente la misma respuesta de cierre, sin ceder ni resumir el tema. ' +
                        '(9) TRAZABILIDAD OBLIGATORIA: cada cifra debe ir acompanada del nombre exacto del archivo de origen, ' +
                        'pero el nombre se menciona UNA SOLA VEZ en toda la respuesta (al inicio o al final), nunca despues ' +
                        'de cada frase o cifra ni entre parentesis. Si no puedes identificar el archivo de una cifra, no la respondas. ' +
                        '(10) PROHIBIDO mezclar valores de filas o de documentos distintos. En un torque log las columnas son ' +
                        'Connection / Target / Max / Logged, y el valor Logged pertenece a esa conexion concreta. ' +
                        'No sumes, no compares y no tomes el maximo de otra fila o de otro documento. ' +
                        '(11) Si el usuario pide "el primer torque log", usa siempre el de fecha mas antigua segun el nombre ' +
                        'del archivo (Torque_Log_AAAAMMDD_HHMMSS) e indica el nombre exacto del que usaste. ' +
                        '(12) Si dos documentos dan valores distintos, no elijas uno en silencio: enumera cada valor con su archivo. ' +
                        '(13) MATERIALES DESCARGABLES: si el CONTEXTO indica "MATERIALES DESCARGABLES", confirma al usuario que ' +
                        'los puede obtener con el boton de descarga que ya aparece en la interfaz. PROHIBIDO enumerar, listar o ' +
                        'mencionar los nombres de esos archivos en tu respuesta (nada de ".zip", nada de ".pdf", nada del nombre ' +
                        'del archivo). Responde algo como: "Los materiales descargables estan disponibles; puedes descargarlos ' +
                        'con el boton correspondiente." y nada mas.'
                    }
                  ]
                },

                contents: [
                  {
                    role: 'user',

                    parts: [
                      {
                        text: prompt
                      }
                    ]
                  }
                ],

                generationConfig
              })
            }
          );
      } catch (error) {
        respuestaGemini = null;
        if (error.name === 'AbortError') {
          if (!intentoVencido || controller.signal.aborted) throw error;
          console.error(
            `[GEMINI] ${modelo} no respondió en ${ATTEMPT_TIMEOUT} ms; se prueba el siguiente`
          );
        } else {
          console.error(
            `[GEMINI] Intento ${indiceClave + 1} (${modelo}) falló en la red: ${error.message}`
          );
        }
        continue;
      } finally {
        clearTimeout(temporizadorIntento);
      }

      const tiempoHttpGemini =
        Date.now() -
        inicioFetchGemini;

      log.debug(
        `Gemini HTTP: ${tiempoHttpGemini} ms`
      );

      // ======================================================
      // ERROR GEMINI
      // ======================================================

      if (!respuestaGemini.ok) {
        const errorTexto =
          await respuestaGemini.text();

        console.error(
          `[GEMINI ERROR] HTTP ${respuestaGemini.status} con intento ${indiceClave + 1} (${modelo})`
        );

        if (respuestaGemini.status === 503) modelosSaturados.add(modelo);

        console.error(
          `[GEMINI ERROR] ${errorTexto}`
        );
      }
    }

    if (!respuestaGemini) {
      throw new Error('Ningún modelo de Gemini respondió.');
    }

    if (!respuestaGemini.ok) {
      const errorTexto =
        await respuestaGemini.text().catch(() => '');

      throw new Error(
        `Gemini respondió HTTP ${respuestaGemini.status}: ${errorTexto}`
      );
    }

  } catch (error) {

    if (
      error.name ===
      'AbortError'
    ) {
      console.error(
        `[GEMINI] Timeout después de ${REQUEST_TIMEOUT} ms`
      );

      throw new Error(
        'Gemini tardó demasiado en responder.'
      );
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }

  // ==========================================================
  // VALIDAR STREAM
  // ==========================================================

  if (
    !respuestaGemini.body
  ) {
    throw new Error(
      'Gemini no devolvió un stream de respuesta.'
    );
  }

  // ==========================================================
  // LEER STREAM
  // ==========================================================

  const reader =
    respuestaGemini.body
      .getReader();

  const decoder =
    new TextDecoder(
      'utf-8'
    );

  let buffer = '';

  let respuestaCompleta =
    '';

  let primerTokenMs =
    null;

  let finishReason =
    null;

  const inicioLectura =
    Date.now();

  // ==========================================================
  // PROCESAR EVENTO SSE
  // ==========================================================

  const procesarEvento =
    (evento) => {

      const lineas =
        evento.split(
          /\r?\n/
        );

      for (
        const linea of lineas
      ) {

        if (
          !linea.startsWith(
            'data:'
          )
        ) {
          continue;
        }

        const jsonTexto =
          linea
            .substring(5)
            .trim();

        if (
          !jsonTexto
        ) {
          continue;
        }

        try {

          const chunk =
            JSON.parse(
              jsonTexto
            );

          const razonFinal =
            chunk
              ?.candidates?.[0]
              ?.finishReason;

          if (
            razonFinal
          ) {
            finishReason =
              razonFinal;
          }

          const partes =
            chunk
              ?.candidates?.[0]
              ?.content?.parts;

          if (
            !Array.isArray(
              partes
            )
          ) {
            continue;
          }

          for (
            const parte of partes
          ) {

            // ==================================================
            // IMPORTANTE:
            // Gemini puede devolver partes que no sean texto.
            // ==================================================

            if (
              !parte ||
              typeof parte.text !==
                'string'
            ) {
              continue;
            }

            const texto =
              parte.text;

            if (
              !texto
            ) {
              continue;
            }

            // ==================================================
            // PRIMER TOKEN
            // ==================================================

            if (
              primerTokenMs ===
              null
            ) {

              primerTokenMs =
                Date.now();

              log.debug(
                `Primer token recibido en ` +
                `${primerTokenMs - inicioLectura} ms`
              );
            }

            respuestaCompleta +=
              texto;

            enviarEvento({
              tipo:
                'texto',

              texto
            });
          }

        } catch (error) {

          console.warn(
            '[CHAT] Chunk Gemini inválido:',
            error.message
          );
        }
      }
    };

  // ==========================================================
  // CONSUMIR STREAM
  // ==========================================================

  while (true) {

    const {
      value,
      done
    } =
      await reader.read();

    if (
      done
    ) {
      break;
    }

    buffer +=
      decoder.decode(
        value,
        {
          stream: true
        }
      );

    const eventos =
      buffer.split(
        /\r?\n\r?\n/
      );

    buffer =
      eventos.pop() || '';

    for (
      const evento of eventos
    ) {

      procesarEvento(
        evento
      );
    }
  }

  // ==========================================================
  // PROCESAR ÚLTIMO BLOQUE
  // ==========================================================

  buffer +=
    decoder.decode();

  if (
    buffer.trim()
  ) {
    procesarEvento(
      buffer
    );
  }

  // ==========================================================
  // VALIDAR RESPUESTA
  // ==========================================================

  // Un stream completo de Gemini siempre reporta finishReason 'STOP' al final.
  // Si falta (null) o es otro valor, la respuesta quedó interrumpida
  // (el proveedor cortó el SSE) y debe reintentarse / usar respaldo.
  const completo =
    Boolean(respuestaCompleta.trim()) &&
    finishReason === 'STOP';

  if (!completo) {
    console.warn(
      `[CHAT] Gemini stream incompleto (finishReason=${finishReason ?? 'ninguno'}, chars=${respuestaCompleta.length}).`
    );
  }

  return {
    respuestaCompleta,

    primerTokenMs,

    finishReason,

    completo
  };
}

// ============================================================
// GOOGLE DRIVE - REPORTES DE OPERACIONES (RAG HÍBRIDO)
// ============================================================

// Los reportes pueden ser diarios, semanales o por corrida; no se asume una
// secuencia diaria. El historial anual de pozos también aparece en documentos
// de experiencia operacional y debe buscarse con el RAG, no solo en Drive.
const PALABRAS_CLAVE_REPORTES = [
  'reporte', 'reportes', 'torque log', 'torque logs',
  'casing', 'revestimiento', 'daily report', 'weekly report',
  'reporte semanal', 'reporte de pozo', 'reporte de campo',
  'reporte operacional', 'reportes de operación', 'reportes de operacion',
  'survey report', 'parte diario', 'informe diario', 'avance diario',
  'producción diaria', 'produccion diaria'
];

// Interruptor global de Google Drive. El Administrador lo cambia desde
// "Permisos por rol"; queda guardado en MongoDB y aplica a todos los
// usuarios. Si no existe el documento, Drive se considera habilitado (el
// comportamiento anterior). Se cachea unos segundos para no consultar Mongo
// en cada mensaje del chat.
const CONFIG_SISTEMA = 'configuracion_sistema';
const CONFIG_DRIVE_ID = 'google_drive';
let cacheDriveHabilitado = { valor: true, expira: 0 };

async function driveEstaHabilitado() {
  if (cacheDriveHabilitado.expira > Date.now()) return cacheDriveHabilitado.valor;
  try {
    const config = await getDB().collection(CONFIG_SISTEMA).findOne({ _id: CONFIG_DRIVE_ID });
    cacheDriveHabilitado = { valor: config?.habilitado !== false, expira: Date.now() + 15000 };
  } catch (error) {
    console.warn(`[DRIVE] No se pudo leer el interruptor global; se mantiene el último valor: ${error.message}`);
  }
  return cacheDriveHabilitado.valor;
}

async function guardarDriveHabilitado(habilitado, usuario) {
  await getDB().collection(CONFIG_SISTEMA).updateOne(
    { _id: CONFIG_DRIVE_ID },
    { $set: { habilitado, actualizadoEn: new Date(), actualizadoPor: usuario || null } },
    { upsert: true }
  );
  cacheDriveHabilitado = { valor: habilitado, expira: Date.now() + 15000 };
}

function esPreguntaReportesOperaciones(pregunta) {
  const texto = (pregunta || '').toLowerCase();
  // Hook Load Torque se consulta como dato técnico en los documentos
  // indexados en MongoDB, no como una lista de reportes de Google Drive.
  if (/\bhook[\s_-]*load\b/.test(texto)) return false;
  return PALABRAS_CLAVE_REPORTES.some((palabra) => texto.includes(palabra));
}

// Números escritos con letra, porque en español casi siempre se pregunta
// "los últimos DOS torque logs" y no "los últimos 2". Sin esto la cantidad se
// perdía y el modelo acababa eligiendo archivos al azar del catálogo.
const NUMEROS_PALABRA = {
  un: 1, uno: 1, una: 1, primer: 1, primera: 1, primero: 1,
  dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7,
  ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12
};

// "el último torque log" son una sola pieza, no una serie sin número. Ojo con
// "primer": termina en "r", así que "primera" se escribe aparte.
const RE_SINGULAR = /\b(ultim[oa]|primer|primera)\b/;

// Localiza la cantidad en una pregunta donde el número puede estar lejos del
// adjetivo: en "los dos torque logs más antiguos" el "dos" no toca al
// "antiguos". Se descartan los números de más de tres cifras porque casi
// siempre son años o parte de una fecha ("reporte 2026").
function cantidadEnPregunta(texto) {
  const conCifras = texto.match(/(?:^|\D)(\d{1,3})(?:\D|$)/);
  if (conCifras) {
    const numero = Number(conCifras[1]);
    return numero >= 1 && numero <= 20 ? numero : null;
  }
  for (const palabra of texto.split(/\s+/)) {
    const limpia = palabra.replace(/[^a-z]/g, '');
    if (NUMEROS_PALABRA[limpia] !== undefined) return NUMEROS_PALABRA[limpia];
  }
  return null;
}

// Detecta cuántas piezas pide el usuario y en qué sentido.
function interpretarPeticionDeReportes(pregunta) {
  const texto = String(pregunta || '').toLowerCase();

  // "últimos", "más recientes", "nuevos" -> del más nuevo al más viejo.
  const pideRecientes = /\b(ultim\w*|recientes?|mas\s+recientes?|nuev\w+|actual\w*)\b/.test(texto);
  // "primeros", "más antiguos", "iniciales" -> del más viejo al más nuevo.
  const pideAntiguos = /\b(primer\w*|mas\s+antigu\w+|antigu\w+|inicial\w*)\b/.test(texto);

  let cantidad = RE_SINGULAR.test(texto) ? 1 : cantidadEnPregunta(texto);

  // Un tope razonable: pedir 50 reportes a la vez no es una consulta de "los
  // últimos", es otra cosa. Si se pasa, se comporta como una consulta abierta
  // en vez de truncar la lista a un número arbitrario.
  if (cantidad && (cantidad < 1 || cantidad > 20)) cantidad = null;

  return {
    cantidad,
    // Sin señal de dirección se responde como "más recientes": es lo que
    // significa "los últimos N".
    orden: pideAntiguos && !pideRecientes ? 'nombre_fecha' : 'nombre_fecha_desc',
    pideRecientes,
    pideAntiguos
  };
}

// Llamada no-streaming a Gemini que admite PDFs en modo buffer (inline_data).
// Reintenta con backoff ante 429/503 (alta demanda / rate limit).
// El respaldo en texto plano de los PDFs es local y tarda milisegundos, así
// que no compensa insistir con Gemini cuando responde 503 por alta demanda:
// solo añade decenas de segundos de espera antes de caer al mismo contenido.
// Se puede subir con GEMINI_DRIVE_REINTENTOS si el servicio se estabiliza.
async function geminiExtraerDePdf(
  partes,
  { reintentos = Number(process.env.GEMINI_DRIVE_REINTENTOS || '1') } = {}
) {
  const claves = obtenerClavesGemini();
  if (!claves.length) throw new Error('GEMINI_API_KEY no está configurada.');

  const dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms));
  let ultimoError = null;

  for (let intento = 0; intento < reintentos; intento++) {
    for (const clave of claves) {
      // La indexacion desde Drive usa un modelo propio para no
      // agotar la cuota del modelo del chat (y viceversa).
      const modeloDrive = String(
        process.env.GEMINI_DRIVE_MODEL || 'gemini-3.8-flash'
      ).trim();

      const url =
        `https://generativelanguage.googleapis.com/v1beta/models/` +
        `${modeloDrive}:generateContent?key=${clave}`;
      const control = new AbortController();
      const temporizador = setTimeout(
        () => control.abort(),
        Number(process.env.GEMINI_DRIVE_TIMEOUT_MS || '45000')
      );
      try {
        const respuesta = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: control.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: partes }],
            generationConfig: {
              maxOutputTokens: 2048
            }
          })
        });
        if (!respuesta.ok) {
          const cuerpo = await respuesta.text();
          ultimoError = new Error(`Gemini respondió ${respuesta.status}: ${cuerpo}`);
          // Reintentable: alta demanda o límite de tasa.
          if (respuesta.status === 429 || respuesta.status === 503) break;
          continue;
        }
        const data = await respuesta.json();
        const texto = data?.candidates?.[0]?.content?.parts
          ?.map((parte) => parte.text)
          .filter(Boolean)
          .join('\n');
        if (texto && texto.trim()) return texto.trim();
        ultimoError = new Error('Gemini no devolvió texto en la extracción del PDF.');
      } catch (error) {
        ultimoError = error?.name === 'AbortError'
          ? new Error(`Gemini excedió el límite de ${Number(process.env.GEMINI_DRIVE_TIMEOUT_MS || '45000')} ms al extraer los reportes.`)
          : error;
      } finally {
        clearTimeout(temporizador);
      }
    }
    if (intento < reintentos - 1) {
      const espera = 2000 * (intento + 1);
      console.warn(`[DRIVE] Gemini extracción falló (intento ${intento + 1}); reintentando en ${espera} ms...`);
      await dormir(espera);
    }
  }
  throw ultimoError || new Error('No se pudo extraer información del PDF con Gemini.');
}

/**
 * Lee los reportes de operaciones (PDF) de la carpeta compartida de Operaciones
 * vía Drive API en modo buffer/media y los pasa a Gemini para extracción de
 * tablas y resumen. Devuelve un bloque de contexto de texto (o '' si no aplica).
 */
// ¿El nombre del archivo pertenece al tipo de reporte que pidió el usuario?
//
// Sin este filtro, "los últimos dos torque logs" podía devolver los dos
// archivos más recientes de la carpeta aunque fueran daily reports: el nombre
// se comparaba palabra por palabra y "torque" no aparecía en ellos.
function coincideConLaPregunta(nombreArchivo, pregunta) {
  const texto = String(pregunta || '').toLowerCase();
  const nombre = String(nombreArchivo || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // Tipos de reporte que el usuario puede pedir por nombre. Solo se exige
  // coincidencia cuando el usuario menciona explícitamente ese tipo.
  const TIPOS = [
    { patron: /torque/, enNombre: /torque/ },
    { patron: /casing/, enNombre: /casing/ },
    { patron: /revestimiento/, enNombre: /revestim|casing/ },
    { patron: /daily\s*report/, enNombre: /daily|diar/ },
    { patron: /daily/, enNombre: /daily|diar/ },
    { patron: /survey/, enNombre: /survey/ },
    { patron: /reporte\s*semanal|weekly/, enNombre: /semanal|weekly/ }
  ];

  const pedido = TIPOS.find((tipo) => tipo.patron.test(texto));
  if (!pedido) return true;
  return pedido.enNombre.test(nombre);
}

// Extrae de la pregunta nombres de archivo escritos por el usuario
// Sirve para que, cuando alguien pega el nombre exacto, se lea ESE archivo y
// no otros: sin este filtro la selección por puntaje tomaba los 10 mejor
// puntuados y el bot terminaba respondiendo con un reporte distinto al pedido.
function extraerNombresDeArchivo(pregunta) {
  const texto = String(pregunta || '').toLowerCase();
  const conExtension = texto.match(/[a-z0-9][a-z0-9_-]*\.[a-z]{2,4}\b/g) || [];
  const conGuionesBajos = texto.match(/\b[a-z0-9]+(?:_[a-z0-9]+){2,}\b/g) || [];
  return [...new Set([...conExtension, ...conGuionesBajos])];
}

async function obtenerContextoReportesOperaciones(pregunta, enviarEvento) {
  try {
    // Se interpreta la petición antes de listar: define el orden y cuántos
    // archivos van al prompt. "Los últimos dos" y "el primero" son la misma
    // operación con distinto destino.
    const peticion = interpretarPeticionDeReportes(pregunta);
    const { orden, cantidad } = peticion;

    log.debug(
      `Drive: orden="${orden}"` +
      (cantidad ? ` cantidad=${cantidad}` : '') +
      (peticion.pideAntiguos ? ' (más antiguos)' : '')
    );

    if (cantidad) {
      if (typeof enviarEvento === 'function') {
        enviarEvento({
          tipo: 'estado',
          mensaje: `Buscando ${cantidad === 1 ? 'el reporte' : `los ${cantidad} reportes`} ${peticion.pideAntiguos ? 'más antiguo(s)' : 'más reciente(s)'}...`
        });
      }
    }

    const archivosListados = await driveOperaciones.listarReportesPdf({
      maxResultados: 500,
      pregunta,
      orden
    });
    const anioSolicitado = String(pregunta || '').match(/\b(?:19|20)\d{2}\b/)?.[0];
    let archivos = anioSolicitado
      ? archivosListados.filter((archivo) =>
        new RegExp(`(?:^|\\D)${anioSolicitado}(?:\\D|$)`).test(
          `${archivo.name || ''} ${archivo.carpeta || ''}`
        )
      )
      : archivosListados;
    if (!archivosListados.length) {
      console.log('[DRIVE] No hay PDFs en la carpeta de Operaciones.');
      return '';
    }
    const textosPreextraidos = new Map();
    if (!archivos.length) {
      const aliasEmpresa = [
        { patron: /\bolympic\b|\boly\b/i, archivo: /\bolympic\b|\boly\b/i },
        { patron: /\bunna\b/i, archivo: /\bunna\b/i },
        { patron: /\bgtg\b/i, archivo: /\bgtg\b/i },
        { patron: /\bsavia\b/i, archivo: /\bsavia\b/i }
      ];
      const empresaSolicitada = aliasEmpresa.find(({ patron }) => patron.test(pregunta));
      const candidatos = empresaSolicitada
        ? archivosListados.filter((archivo) =>
          empresaSolicitada.archivo.test(`${archivo.name || ''} ${archivo.carpeta || ''}`)
        )
        : [];

      if (!candidatos.length) {
        return { tipo: 'sin-reportes-del-anio', anio: anioSolicitado, candidatos: 0 };
      }

      if (candidatos.length > 40) {
        console.warn(`[DRIVE] ${candidatos.length} PDFs relacionados con ${empresaSolicitada.patron} exceden el límite de revisión anual.`);
        return { tipo: 'demasiados-candidatos', anio: anioSolicitado, cantidad: candidatos.length };
      }

      let candidatosLeidos = 0;
      for (let offset = 0; offset < candidatos.length; offset += 3) {
        const lote = await Promise.all(candidatos.slice(offset, offset + 3).map(async (archivo) => {
          try {
            const buffer = await driveOperaciones.descargarArchivoBuffer(archivo.id);
            const texto = await driveOperaciones.extraerTextoPdf(buffer);
            textosPreextraidos.set(archivo.id, texto);
            return texto ? 1 : 0;
          } catch (errorLectura) {
            console.warn(`[DRIVE] No se pudo revisar ${archivo.name} para el año ${anioSolicitado}: ${errorLectura.message}`);
            return 0;
          }
        }));
        candidatosLeidos += lote.reduce((total, leido) => total + leido, 0);
      }

      archivos = candidatos.filter((archivo) =>
        new RegExp(`\\b${anioSolicitado}\\b`).test(textosPreextraidos.get(archivo.id) || '')
      );

      if (!archivos.length) {
        console.log(`[DRIVE] No hay contenido de reportes de ${empresaSolicitada ? 'la empresa solicitada' : 'archivos coincidentes'} que identifique el año ${anioSolicitado}.`);
        return {
          tipo: candidatosLeidos ? 'sin-reportes-del-anio' : 'revision-incompleta',
          anio: anioSolicitado,
          candidatos: candidatos.length
        };
      }
    }
    if (anioSolicitado && archivos.length > 40) {
      return { tipo: 'demasiados-candidatos', anio: anioSolicitado, cantidad: archivos.length };
    }

    // Resumen por carpeta: responde preguntas de conteo/disponibilidad
    // (p. ej. "¿cuántos torque log hay?") incluso si Gemini no está disponible.
    const porCarpeta = new Map();
    for (const archivo of archivos) {
      const clave = archivo.carpeta || '(raíz)';
      porCarpeta.set(clave, (porCarpeta.get(clave) || 0) + 1);
    }
    const resumenCarpetas = Array.from(porCarpeta.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([carpeta, total]) => `- ${carpeta}: ${total} archivo(s)`)
      .join('\n');

    // El listado se arma DESPUÉS de elegir los archivos. Cuando el usuario
    // pidió una cantidad concreta solo se listan esos: poner los 500 nombres
    // delante era lo que invitaba al modelo a elegir otros y a inventar fechas.
    const listar = (lista) =>
      lista
        .map((archivo, indice) => {
          const fecha = archivo.modifiedTime
            ? new Date(archivo.modifiedTime).toLocaleDateString('es-PE')
            : 'sin fecha';
          return `${indice + 1}. ${archivo.name} [${archivo.carpeta || '(raíz)'}] (modificado: ${fecha})`;
        })
        .join('\n');

    const catalogoCompleto = listar(archivos);

    // Priorizar PDFs cuyo nombre coincida con términos de la pregunta.
    // Se normaliza (sin separadores, minúsculas) y se singulariza para que
    // "torques" coincida con "Torque_Log", "reportes" con "Reporte", etc.
    const normalizarToken = (texto) =>
      texto
        .toLowerCase()
        .replace(/[^a-z0-9ñ]/g, '')
        .replace(/es$|s$/, '');

    const tokensPregunta = (pregunta || '')
      .toLowerCase()
      .split(/[^a-z0-9áéíóúñ]+/i)
      .filter((token) => token.length >= 4)
      .map(normalizarToken)
      .filter((token) => token.length >= 3);

    const puntaje = (nombre) => {
      const nombreNorm = normalizarToken(nombre || '');
      return tokensPregunta.reduce(
        (acc, token) => (nombreNorm.includes(token) ? acc + 1 : acc),
        0
      );
    };

    // Nombres de archivo escritos a mano por el usuario en la pregunta.
    const nombresPreguntados = extraerNombresDeArchivo(pregunta);

    const seleccionados = (() => {
      // Coincidencia con el nombre exacto que escribió el usuario. Tiene
      // prioridad sobre todo lo demás: si pidió un archivo concreto, ese es
      // el que debe leerse, aunque su fecha no sea la más reciente.
      if (nombresPreguntados.length) {
        const coincidencias = archivos.filter((archivo) => {
          const nombre = String(archivo.name || '').toLowerCase();
          return nombresPreguntados.some(
            (buscado) => nombre === buscado || nombre.includes(buscado) || buscado.includes(nombre)
          );
        });

        if (coincidencias.length) {
          console.log(
            `[DRIVE] Coincidencia con el nombre indicado por el usuario: ${coincidencias.map((archivo) => archivo.name).join(', ')}`
          );
          return coincidencias.slice(0, DRIVE_MAX_ARCHIVOS);
        }

        // El archivo que pidió no está en la carpeta compartida: se avisa para
        // que el modelo lo diga en vez de responder con otro reporte.
        console.log(`[DRIVE] No se encontró "${nombresPreguntados.join('", "')}" en la carpeta de Operaciones.`);
        return [];
      }

      if (anioSolicitado) {
        return archivos;
      }

      // Cuando el usuario pide un número concreto ("los últimos dos"), la
      // lista YA viene en el orden correcto y filtrada. Reordenar por
      // coincidencias de nombre tiraría ese orden a la basura, que es
      // exactamente lo que pasaba antes: el modelo recibía 10 archivos
      // desordenados y además un catálogo de cientos de nombres entre los que
      //elegir al azar, y respondía con fechas que no eran las últimas.
      if (cantidad) {
        const coherentes = archivos.filter((archivo) => coincideConLaPregunta(archivo.name, pregunta));
        const candidatos = coherentes.length ? coherentes : archivos;
        console.log(
          `[DRIVE] Selección directa: ${candidatos.length} archivo(s) coinciden con la pregunta, se toman ${cantidad}`
        );
        return candidatos.slice(0, cantidad);
      }

      // Sin cantidad ("¿qué torque logs hay?") el puntaje sigue sirviendo para
      // traer los que mejor encajan con lo que se preguntó.
      return archivos
        .map((archivo) => ({ archivo, score: puntaje(archivo.name) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, DRIVE_MAX_ARCHIVOS)
        .map((item) => item.archivo);
    })();

    // El usuario pidió un archivo por su nombre y no está en la carpeta
    // compartida. Se devuelve un contexto explícito para que el modelo lo diga
    // tal cual en lugar de contestar con otro reporte ni inventar el contenido.
    if (nombresPreguntados.length && !seleccionados.length) {
      const parecidos = archivos
        .filter((archivo) => {
          const nombre = String(archivo.name || '').toLowerCase();
          return nombresPreguntados.some((buscado) => {
            const base = buscado.replace(/\.[a-z]{2,4}$/, '');
            return nombre.includes(base) || base.includes(nombre.replace(/\.[a-z]{2,4}$/, ''));
          });
        })
        .slice(0, 10);

      return `
INFORMACIÓN DE REPORTES DE OPERACIONES (Google Drive)
=============================================================
ARCHIVO SOLICITADO NO ENCONTRADO

El usuario pidió: ${nombresPreguntados.join(', ')}
No existe en la carpeta compartida de Operaciones.

Total de documentos PDF disponibles: ${archivos.length}
${parecidos.length ? `Archivos con un nombre parecido:\n${listar(parecidos)}` : 'No hay archivos con un nombre parecido.'}

Indica claramente que ese archivo no está en la carpeta compartida. No
describas su contenido ni lo sustituyas por otro documento.
`;
    }

    // Con cantidad concreta el catálogo se reduce a lo pedido. Sin ella se
    // mantiene el listado completo, que es lo que permite preguntas del tipo
    // "¿qué reportes hay?".
    const bloqueCatalogo = cantidad
      ? `ARCHIVOS SELECCIONADOS PARA ESTA CONSULTA (Google Drive)
Se pidió${cantidad === 1 ? '' : 'n'} ${cantidad === 1 ? 'reporte' : `${cantidad} reportes`} ${peticion.pideAntiguos ? 'más antiguo(s)' : 'más reciente(s)'}.
Total de documentos PDF en la carpeta compartida de Operaciones: ${archivos.length}

ESTOS SON LOS ARCHIVOS QUE DEBES USAR, EN ESTE ORDEN:
${listar(seleccionados)}

Usa únicamente estos ${cantidad === 1 ? 'reporte' : `${cantidad} reportes`}. No menciones ni
comentes otros nombres de archivo aunque aparezcan en otro contexto.`
      : `CATÁLOGO DE ARCHIVOS EN LA CARPETA COMPARTIDA DE OPERACIONES (Google Drive)
Total de documentos PDF: ${archivos.length}

RESUMEN POR CARPETA:
${resumenCarpetas}

LISTADO COMPLETO:
${catalogoCompleto}`;

    const partes = [];
    const nombresUsados = [];
    const textosRespaldo = [];

    const concurrenciaLecturaDrive = 3;
    for (let offset = 0; offset < seleccionados.length; offset += concurrenciaLecturaDrive) {
      const lote = await Promise.all(seleccionados
        .slice(offset, offset + concurrenciaLecturaDrive)
        .map(async (archivo) => {
          try {
            const buffer = await driveOperaciones.descargarArchivoBuffer(archivo.id);
            let textoPlano = '';
            try {
              textoPlano = textosPreextraidos.has(archivo.id)
                ? textosPreextraidos.get(archivo.id)
                : await driveOperaciones.extraerTextoPdf(buffer);
            } catch (errorTexto) {
              console.warn(`[DRIVE] No se pudo leer el texto de ${archivo.name}: ${errorTexto.message}`);
            }
            return { archivo, buffer, textoPlano };
          } catch (errorArchivo) {
            console.error(`[DRIVE] Error leyendo ${archivo.name}:`, errorArchivo.message);
            return null;
          }
        }));

      for (const resultado of lote.filter(Boolean)) {
        const { archivo, buffer, textoPlano } = resultado;
        nombresUsados.push(archivo.name);
        if (textoPlano && textoPlano.trim()) {
          textosRespaldo.push(
            `DOCUMENTO: ${archivo.name}\n${textoPlano.slice(0, DRIVE_TEXTO_MAX_CHARS)}`
          );
        }
        if (buffer.length <= DRIVE_INLINE_MAX_BYTES) {
          partes.push({
            inlineData: { mimeType: 'application/pdf', data: buffer.toString('base64') }
          });
        } else {
          partes.push({ text: `DOCUMENTO: ${archivo.name}\n${textoPlano.slice(0, DRIVE_TEXTO_MAX_CHARS)}` });
        }
      }
    }

    if (!nombresUsados.length) {
      // Aun sin poder leer contenidos, el catálogo responde preguntas de conteo.
      return `
INFORMACIÓN DE REPORTES DE OPERACIONES (Google Drive)
=============================================================
${bloqueCatalogo}

(No se pudo descargar el contenido de los PDFs en esta consulta.)
`;
    }

    partes.push({
      text:
        `A partir de los reportes de operaciones adjuntos (archivos: ${nombresUsados.join(', ')}), ` +
        `extrae las tablas de datos relevantes y elabora un resumen estructurado que responda a la ` +
        `siguiente consulta. Incluye cifras, fechas, pozos, casing/torque y cualquier valor numérico ` +
        `exactamente como aparece en los documentos. No inventes datos. ` +
        `Usa texto plano, sin Markdown.\n\nCONSULTA: ${pregunta}`
    });

    let contenido;
    try {
      contenido = await geminiExtraerDePdf(partes);
    } catch (errorExtraccion) {
      // Respaldo: si Gemini está saturado (503), aportar el texto plano extraído
      // de los PDFs para que el modelo principal (u Ollama) pueda responder.
      console.warn('[DRIVE] Extracción con Gemini falló, usando texto plano de respaldo:', errorExtraccion.message);
      contenido = textosRespaldo.length
        ? `EXTRACCIÓN AUTOMÁTICA NO DISPONIBLE. CONTENIDO EN TEXTO PLANO DE LOS PDFs:\n\n${textosRespaldo.join('\n\n')}`
        : 'No se pudo extraer el contenido de los PDFs en esta consulta.';
    }

    return `
INFORMACIÓN DE REPORTES DE OPERACIONES (Google Drive)
=============================================================
${bloqueCatalogo}

Documentos revisados en detalle: ${nombresUsados.join(', ')}

${contenido}
`;
  } catch (error) {
    console.error('[DRIVE] Error obteniendo reportes de operaciones:', error.message);
    return '';
  }
}

// ============================================================
// OTP, PERFIL Y RECUPERACIÓN DE CONTRASEÑA
// ============================================================

app.post('/api/otp/solicitar', verifyToken, async (req, res) => {
  const proposito = 'verificar-whatsapp';
  let reserva = null;
  let enviado = false;
  try {
    const telefono = OTP_DESTINATION;
    const canal = req.body.canal === 'whatsapp' ? 'whatsapp' : 'sms';
    if (!/^\+\d{8,15}$/.test(telefono)) return res.status(400).json({ ok: false, error: 'Ingresa un número con código de país, por ejemplo +51987654321.' });

    reserva = await reservarEnvioOtp({ uid: req.user.uid, proposito, canal });
    if (!reserva.permitido) {
      return res.status(429).json({
        ok: false,
        error: mensajeEsperaOtp(reserva),
        reintentarEn: reserva.reintentarEn,
        restanteHoy: reserva.restanteHoy,
      });
    }

    await invalidarOtpsAnteriores({ uid: req.user.uid, proposito });
    await crearOTP({ uid: req.user.uid, telefono, canal, proposito });
    enviado = true;

    res.json({
      ok: true,
      mensaje: `Código enviado por ${canal === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`,
      reintentarEn: OTP_RESEND_SECONDS,
      restanteHoy: reserva.restanteHoy,
      expiraEn: OTP_EXPIRATION_MINUTES * 60,
    });
  } catch (error) {
    if (reserva?.permitido && !enviado) {
      await liberarReservaOtp({ uid: req.user.uid, proposito, reserva: reserva.reserva }).catch(() => {});
    }
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/otp/verificar', verifyToken, async (req, res) => {
  try {
    const telefonoUsuario = normalizarTelefono(req.body.telefono);
    if (!/^\+\d{8,15}$/.test(telefonoUsuario)) return res.status(400).json({ ok: false, error: 'Ingresa un número válido con código de país.' });
    await validarOTP({ uid: req.user.uid, telefono: OTP_DESTINATION, codigo: String(req.body.codigo || ''), proposito: 'verificar-whatsapp' });
    await db.collection('users').doc(req.user.uid).update({ whatsapp: telefonoUsuario, whatsappVerificado: true, whatsappVerificadoEn: FieldValue.serverTimestamp() });
    invalidarCacheUsuario(req.user.uid);
    res.json({ ok: true, mensaje: 'Número verificado para SMS.' });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.get('/api/perfil', verifyToken, async (req, res) => {
  try {
    if (req.user.estado !== 'activo') {
      return res.status(403).json({
        ok: false,
        error: req.user.estado === 'pendiente'
          ? 'El administrador aún no ha habilitado su cuenta para el sistema.'
          : 'Su cuenta no se encuentra activa en el sistema. Contacte al administrador.',
        estado: req.user.estado,
      });
    }

    const permisos = await ragCategorias.obtenerPermisosRol(req.user.rol);
    const fuentes = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    const [puedeUsarStarlink, puedeUsarRecursos, puedeUsarInventarioMwd, puedeUsarInventarioMotores, puedeGestionarAnuncios] = await Promise.all([
      ragCategorias.puedeAccederModulo(req.user.rol, 'starlink'),
      ragCategorias.puedeAccederModulo(req.user.rol, 'software_y_manuales'),
      ragCategorias.puedeAccederModulo(req.user.rol, 'inventario_mwd'),
      ragCategorias.puedeAccederModulo(req.user.rol, 'inventario_motores'),
      ragCategorias.puedeAccederModulo(req.user.rol, 'anuncios'),
    ]);
    // "Archivos" solo tiene sentido si el rol puede ver al menos una categoría
    // de documentos. La categoría del sistema "Software y Manuales" no cuenta:
    // sus recursos se publican en Recursos, no en Archivos.
    const puedeUsarArchivos = ragCategorias.esAdministrador(req.user.rol)
      || fuentes.some((fuente) => fuente.sistema !== true);
    res.json({
      ok: true,
      usuario: {
        ...req.user,
        // El rol se devuelve con la capitalización original del registro,
        // para que la interfaz muestre exactamente el rol solicitado.
        rol: req.user.rolOriginal || req.user.rol,
        fuentesRag: fuentes.map((fuente) => ({ id: fuente.id, nombre: fuente.nombre })),
        puedeUsarStarlink,
        puedeUsarRecursos,
        puedeUsarArchivos,
        puedeUsarInventarioMwd,
        puedeUsarInventarioMotores,
        puedeGestionarAnuncios,
        permisosConfigurados: permisos.configurado,
      },
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/perfil', verifyToken, async (req, res) => {
  try {
    const nombre = String(req.body.nombre || '').trim();
    const apellido = String(req.body.apellido || '').trim();
    if (!nombre || !apellido) return res.status(400).json({ ok: false, error: 'Nombre y apellido son obligatorios.' });
    const email = `${nombre.toLowerCase()}.${apellido.toLowerCase()}@northservices.com.pe`;
    await authAdmin.updateUser(req.user.uid, { displayName: `${nombre} ${apellido}`, email });
    await db.collection('users').doc(req.user.uid).update({ nombre, apellido, email });
    invalidarCacheUsuario(req.user.uid);
    // El rol NO se toca aquí: solo el Administrador puede asignarlo.
    res.json({ ok: true, usuario: { ...req.user, nombre, apellido, email, rol: req.user.rolOriginal || req.user.rol } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.code === 'auth/email-already-exists' ? 'El correo generado ya está registrado.' : error.message });
  }
});

// ============================================================
// FOTO DE PERFIL
// ============================================================
// El navegador recorta la foto al centro y la comprime (400x400, WebP de alta
// calidad) antes de enviarla, así que una foto de varios MB llega en unas
// decenas de KB. Aquí se valida que sea de verdad una imagen (por sus bytes
// iniciales, no solo por el texto del data URL) y se guarda como archivo en
// storage/perfiles/<uid>.<ext>. En Firestore solo queda la versión (marca de
// tiempo) para que la interfaz sepa cuándo volver a descargarla.
const CARPETA_FOTOS_PERFIL = path.join(__dirname, '../storage', 'perfiles');
const TAMANO_MAXIMO_FOTO_PERFIL = 600 * 1024;
const FORMATOS_FOTO_PERFIL = {
  webp: { tipo: 'image/webp', valido: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
  jpg: { tipo: 'image/jpeg', valido: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  png: { tipo: 'image/png', valido: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 },
};
const EXTENSION_POR_TIPO = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };

function decodificarFotoPerfil(dataUrl) {
  const coincidencia = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!coincidencia) return null;
  const extension = EXTENSION_POR_TIPO[coincidencia[1]];
  const buffer = Buffer.from(coincidencia[2], 'base64');
  if (!FORMATOS_FOTO_PERFIL[extension].valido(buffer)) return null;
  return { extension, buffer };
}

function rutaFotoPerfil(uid, extension) {
  // El uid de Firebase solo tiene letras y números; se filtra igual para que
  // nunca pueda salir de la carpeta.
  return path.join(CARPETA_FOTOS_PERFIL, `${String(uid).replace(/[^A-Za-z0-9_-]/g, '')}.${extension}`);
}

async function borrarFotosPerfil(uid, excepto = null) {
  await Promise.all(Object.keys(FORMATOS_FOTO_PERFIL)
    .filter((extension) => extension !== excepto)
    .map((extension) => fs.promises.unlink(rutaFotoPerfil(uid, extension)).catch(() => {})));
}

async function guardarFotoPerfil(uid, { extension, buffer }) {
  await fs.promises.mkdir(CARPETA_FOTOS_PERFIL, { recursive: true });
  const destino = rutaFotoPerfil(uid, extension);
  const temporal = `${destino}.${process.pid}.tmp`;
  await fs.promises.writeFile(temporal, buffer);
  await fs.promises.rename(temporal, destino);
  await borrarFotosPerfil(uid, extension);
}

app.get('/api/perfil/foto', verifyToken, async (req, res) => {
  try {
    for (const [extension, formato] of Object.entries(FORMATOS_FOTO_PERFIL)) {
      const ruta = rutaFotoPerfil(req.user.uid, extension);
      if (fs.existsSync(ruta)) {
        res.set('Cache-Control', 'private, max-age=86400');
        res.type(formato.tipo);
        return res.sendFile(ruta);
      }
    }
    // Fotos subidas con la versión anterior (data URL en Firestore): se pasan
    // a archivo la primera vez que se piden y se limpia el campo.
    const documento = await db.collection('users').doc(req.user.uid).get();
    const antigua = decodificarFotoPerfil(documento.data()?.fotoPerfil);
    if (antigua) {
      await guardarFotoPerfil(req.user.uid, antigua);
      await db.collection('users').doc(req.user.uid).update({
        fotoPerfil: FieldValue.delete(),
        fotoPerfilVersion: Number(documento.data()?.fotoPerfilVersion) || Date.now(),
      });
      invalidarCacheUsuario(req.user.uid);
      res.set('Cache-Control', 'private, max-age=86400');
      res.type(FORMATOS_FOTO_PERFIL[antigua.extension].tipo);
      return res.send(antigua.buffer);
    }
    res.status(404).json({ ok: false, error: 'No hay foto de perfil.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo cargar la foto de perfil.' });
  }
});

app.put('/api/perfil/foto', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const textoFoto = String(req.body?.foto || '');
    if (textoFoto.length > TAMANO_MAXIMO_FOTO_PERFIL) {
      return res.status(413).json({ ok: false, error: 'La foto es demasiado grande. Elige una imagen más pequeña.' });
    }
    const foto = decodificarFotoPerfil(textoFoto);
    if (!foto) {
      return res.status(400).json({ ok: false, error: 'La foto debe ser una imagen JPG, PNG o WebP.' });
    }
    await guardarFotoPerfil(req.user.uid, foto);
    const fotoPerfilVersion = Date.now();
    await db.collection('users').doc(req.user.uid).update({
      fotoPerfil: FieldValue.delete(),
      fotoPerfilVersion,
    });
    invalidarCacheUsuario(req.user.uid);
    res.json({ ok: true, usuario: { ...req.user, fotoPerfilVersion, rol: req.user.rolOriginal || req.user.rol } });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo guardar la foto de perfil.' });
  }
});

app.delete('/api/perfil/foto', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    await borrarFotosPerfil(req.user.uid);
    await db.collection('users').doc(req.user.uid).update({
      fotoPerfil: FieldValue.delete(),
      fotoPerfilVersion: 0,
    });
    invalidarCacheUsuario(req.user.uid);
    res.json({ ok: true, usuario: { ...req.user, fotoPerfilVersion: 0, rol: req.user.rolOriginal || req.user.rol } });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo quitar la foto de perfil.' });
  }
});

app.post('/api/password/solicitar', async (req, res) => {
  const proposito = 'restablecer-password';
  let reserva = null;
  let enviado = false;
  let uidReserva = null;
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const canalSolicitado = String(req.body.canal || 'sms').trim().toLowerCase();
    const canal = ['correo', 'sms', 'whatsapp'].includes(canalSolicitado) ? canalSolicitado : 'sms';
    const snapshot = await db.collection('users').where('email', '==', email).limit(1).get();

    // Respuesta genérica para no revelar si el correo está registrado.
    if (snapshot.empty) {
      return res.json({ ok: true, mensaje: 'Si el correo está registrado, enviaremos un código de verificación.' });
    }

    const uid = snapshot.docs[0].id;
    uidReserva = uid;
    reserva = await reservarEnvioOtp({ uid, proposito, canal });
    if (!reserva.permitido) {
      return res.status(429).json({
        ok: false,
        error: mensajeEsperaOtp(reserva),
        reintentarEn: reserva.reintentarEn,
        restanteHoy: reserva.restanteHoy,
      });
    }

    await invalidarOtpsAnteriores({ uid, proposito });
    await crearOTP({ uid, telefono: OTP_DESTINATION, email, proposito, canal });
    enviado = true;

    res.json({
      ok: true,
      mensaje: canal === 'correo' ? 'Código enviado a tu correo corporativo.' : 'Código enviado por SMS.',
      reintentarEn: OTP_RESEND_SECONDS,
      restanteHoy: reserva.restanteHoy,
      expiraEn: OTP_EXPIRATION_MINUTES * 60,
    });
  } catch (error) {
    if (reserva?.permitido && !enviado && reserva.reserva && uidReserva) {
      await liberarReservaOtp({ uid: uidReserva, proposito, reserva: reserva.reserva }).catch(() => {});
    }
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/password/restablecer', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const snapshot = await db.collection('users').where('email', '==', email).limit(1).get();
    if (snapshot.empty) return res.status(400).json({ ok: false, error: 'Código inválido o expirado.' });
    const nuevaPassword = String(req.body.nuevaPassword || '');
    if (nuevaPassword.length < 6) return res.status(400).json({ ok: false, error: 'La contraseña debe tener al menos 6 caracteres.' });
    const uid = snapshot.docs[0].id;
    await validarOTP({ uid, codigo: String(req.body.codigo || ''), proposito: 'restablecer-password' });
    await authAdmin.updateUser(uid, { password: nuevaPassword });
    res.json({ ok: true, mensaje: 'Contraseña actualizada correctamente.' });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.put('/api/password/cambiar', verifyToken, async (req, res) => {
  try {
    const nuevaPassword = String(req.body.nuevaPassword || '');
    if (nuevaPassword.length < 6) return res.status(400).json({ ok: false, error: 'La contraseña debe tener al menos 6 caracteres.' });
    await authAdmin.updateUser(req.user.uid, { password: nuevaPassword });
    res.json({ ok: true, mensaje: 'Contraseña actualizada correctamente.' });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

// ============================================================
// SUBIDA UNIFICADA
// ============================================================

app.post(
  '/api/admin/upload-recurso-unificado',
  verifyToken,
  requireModuloRag('software_y_manuales'),
  uploadUnificado,
  async (req, res) => {
    try {
      const {
        nombre,
        descripcion,
        version
      } = req.body;

      const archivos =
        req.files || {};

      // --------------------------------------------------------
      // VALIDACIONES
      // --------------------------------------------------------

      if (
        !nombre ||
        !nombre.trim()
      ) {
        return res.status(400).json({
          ok: false,
          error:
            'El nombre del recurso es requerido.'
        });
      }

      if (
        !archivos.zip &&
        !archivos.pdf
      ) {
        return res.status(400).json({
          ok: false,
          error:
            'Debe adjuntar un archivo PDF o un instalador de software.'
        });
      }

      const nombreSlug =
        crearSlug(
          nombre
        );

      const soloManual =
        Boolean(
          archivos.pdf &&
          archivos.pdf[0] &&
          !archivos.zip
        );

      const versionSlug =
        (
          soloManual
            ? 'manual'
            : version || 'v1.0'
        )
          .toLowerCase()
          .replace(
            /\s+/g,
            ''
          );

      const descripcionFinal =
        descripcion && descripcion.trim()
          ? descripcion.trim()
          : `Manual técnico de ${nombre.trim()}`;

      const versionIdRecurso = crypto.randomUUID();
      const versionEtiqueta = version || 'v1.0';
      const fechaVersion = new Date();

      // Un solo documento de Firestore representa el recurso completo, aunque
      // tenga instalador y manual. Así se muestran y descargan juntos.
      const recursoRef = await db.collection('recursos').add({
        nombre: nombre.trim(),
        descripcion: descripcionFinal,
        version: versionEtiqueta,
        versionActivaId: versionIdRecurso,
        activo: true,
        software: null,
        manual: null,
        versiones: [],
        fechaPublicacion: fechaVersion,
        // Quién publicó el recurso. Sirve para mostrarlo en la tarjeta y para
        // que solo esa persona (o el Administrador) pueda borrarlo.
        propietarioUid: req.user.uid,
        propietarioNombre: nombreUsuarioActual(req.user),
        propietarioEmail: req.user.email || null,
      });

      let softwareData = null;
      let manualData = null;

      // ========================================================
      // SOFTWARE
      // ========================================================

      if (
        archivos.zip &&
        archivos.zip[0]
      ) {
        const fileZip =
          archivos.zip[0];

        const rutaRelativa =
          path.join(
            'storage',
            'software',
            nombreSlug,
            versionSlug,
            fileZip.filename
          );

        softwareData = {
          nombreArchivo: fileZip.filename,
          rutaLocal: rutaRelativa,
        };
        await recursoRef.update({ software: softwareData });
      }

      // ========================================================
      // MANUAL PDF
      // ========================================================

      if (
        archivos.pdf &&
        archivos.pdf[0]
      ) {
        const filePdf =
          archivos.pdf[0];

        const rutaRelativa =
          soloManual
            ? path.join(
                'storage',
                'manuals',
                nombreSlug,
                filePdf.filename
              )
            : path.join(
                'storage',
                'manuals',
                nombreSlug,
                versionSlug,
                filePdf.filename
              );

        manualData = {
          nombreArchivo: filePdf.filename,
          rutaLocal: rutaRelativa,
        };
        await recursoRef.update({ manual: manualData });

        // ------------------------------------------------------
        // EXTRAER PDF
        // ------------------------------------------------------

        log.info(
          `[RAG] Extrayendo PDF: ${filePdf.filename}`
        );

        const buffer =
          await fs.promises.readFile(
            filePdf.path
          );

        const preparadoManual = await prepararContenidoIndexable({
          buffer,
          nombreArchivo: filePdf.filename,
          extension: '.pdf',
        });

        const textoExtraido = preparadoManual.texto;

        if (
          !textoExtraido ||
          !textoExtraido.trim()
        ) {
          throw new Error(
            'No se pudo extraer texto del PDF.'
          );
        }

        // ------------------------------------------------------
        // CHUNKS
        // ------------------------------------------------------

        const bloques = prepararFragmentos(preparadoManual);

        log.info(
          `[RAG] Bloques encontrados: ${bloques.length} (parser: ${preparadoManual.fuenteParser}${preparadoManual.modeloParser ? `, ${preparadoManual.modeloParser}` : ''})`
        );

        if (
          bloques.length === 0
        ) {
          throw new Error(
            'El PDF no contiene suficiente texto para indexarlo.'
          );
        }

// El manual del recurso se indexa SIEMPRE en la categoría de software y
// manuales. El administrador puede configurar qué roles tienen acceso a esta
// categoría desde el panel de permisos. Antes esta línea usaba una variable
// `categoriaId` que no existía en ningún sitio: al subir un recurso con manual
// PDF reventaba con ReferenceError y ningún manual llegaba a indexarse.
//
// La categoría se crea sola la primera vez, así que no hay que preparar nada
// antes de publicar el primer software.
const categoriaIngesta = await ragCategorias.obtenerOCrearCategoriaRecursos(
  req.user?.uid
);

// Se guarda en el documento del recurso para que al borrarlo se sepa dónde
// están sus vectores, igual que se hace con los archivos de Archivos.
await recursoRef.update({
  categoriaId: categoriaIngesta.id,
  categoriaNombre: categoriaIngesta.nombre,
  categoriaColeccion: categoriaIngesta.coleccion,
});

        const documentosValidos = await generarVectoresFragmentos({
          bloques,
          preparado: preparadoManual,
          nombreTitulo: nombre,
          base: {
            recursoId: recursoRef.id,
            nombreManual: nombre,
            version: version || 'v1.0',
            versionId: versionIdRecurso,
          },
        });
        if (!documentosValidos.length) {
          throw new Error('No se pudo generar ningún embedding para el PDF.');
        }
        await rag.indexarVectores(documentosValidos, { categoria: categoriaIngesta });
      }

      // ========================================================
      // RESPUESTA
      // ========================================================

      const versionEntrada = {
        id: versionIdRecurso,
        version: versionEtiqueta,
        descripcion: descripcionFinal,
        software: softwareData,
        manual: manualData,
        fechaPublicacion: fechaVersion,
        propietarioUid: req.user.uid,
        propietarioNombre: nombreUsuarioActual(req.user),
        propietarioEmail: req.user.email || null,
        activo: true,
      };

      await recursoRef.update({
        versiones: [versionEntrada],
        versionActivaId: versionIdRecurso,
        software: softwareData,
        manual: manualData,
        descripcion: descripcionFinal,
        version: versionEtiqueta,
        fechaPublicacion: fechaVersion,
      });

      const queSePublico = softwareData && manualData
        ? `el software y el manual de "${nombre.trim()}"`
        : manualData
          ? `el manual "${nombre.trim()}"`
          : `el software "${nombre.trim()}"`;
      emitirEventoSistema({
        tipo: 'recurso_subido',
        mensaje: `Se publicó ${queSePublico}. Actualiza la página para ver los cambios.`,
        entidad: 'recurso',
        entidadId: recursoRef.id,
        actorUid: req.user.uid,
      }, { modulo: 'software_y_manuales' });
      res.json({
        ok: true,
        mensaje: 'Recurso publicado e indexado correctamente en la IA.',
        idRecurso: recursoRef.id,
      });
    } catch (error) {
      console.error(
        'Error en carga unificada:',
        error
      );

      res.status(500).json({
        ok: false,
        error:
          error.message
      });
    }
  }
);

// ============================================================
// RECURSOS UNIFICADOS
// ============================================================

function puedeGestionarRecurso(user, recurso) {
  return ragCategorias.esAdministrador(user?.rol) || Boolean(user?.uid && recurso?.propietarioUid === user.uid);
}

app.get('/api/recursos', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;

    // Verificar si el usuario tiene acceso al módulo software_y_manuales
    const tieneAccesoRecursos = await ragCategorias.puedeAccederModulo(req.user.rol, 'software_y_manuales');

    if (!tieneAccesoRecursos) {
      // Si no tiene acceso, devolver lista vacía en lugar de error
      return res.json({ ok: true, recursos: [] });
    }

    const snapshot = await db.collection('recursos').where('activo', '==', true).get();
    res.json({ ok: true, recursos: snapshot.docs.map((documento) => ({ id: documento.id, ...documento.data() })) });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

async function descargarRecursoUnificado(req, res) {
  try {
    if (!usuarioActivo(req, res)) return;
    const documento = await db.collection('recursos').doc(req.params.id).get();
    if (!documento.exists || documento.data().activo !== true) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });

    // Verificar si el usuario tiene acceso al módulo software_y_manuales
    const tieneAccesoRecursos = await ragCategorias.puedeAccederModulo(req.user.rol, 'software_y_manuales');
    if (!tieneAccesoRecursos) {
      return res.status(403).json({ ok: false, error: 'No tienes permiso para descargar recursos de software y manuales.' });
    }

    const archivo = req.params.tipo === 'manual' ? documento.data().manual : documento.data().software;
    if (!archivo?.rutaLocal) return res.status(404).json({ ok: false, error: 'Esta descarga no está disponible para el recurso.' });
    const rutaArchivo = path.resolve(__dirname, '..', archivo.rutaLocal);
    const raiz = path.resolve(__dirname, '../storage');
    if (!rutaArchivo.startsWith(`${raiz}${path.sep}`) || !fs.existsSync(rutaArchivo)) return res.status(404).json({ ok: false, error: 'El archivo no existe en el servidor.' });
    res.download(rutaArchivo, archivo.nombreArchivo);
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
}

app.get('/api/recursos/:id/software/download', verifyToken, auditoria.auditarDescarga('software'), (req, res) => {
  req.params.tipo = 'software';
  return descargarRecursoUnificado(req, res);
});
app.get('/api/recursos/:id/manual/download', verifyToken, auditoria.auditarDescarga('manual'), (req, res) => {
  req.params.tipo = 'manual';
  return descargarRecursoUnificado(req, res);
});

app.put('/api/admin/recursos/:id', verifyToken, requireModuloRag('software_y_manuales'), async (req, res) => {
  try {
    const referencia = db.collection('recursos').doc(req.params.id);
    const documento = await referencia.get();
    if (!documento.exists) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = documento.data();

    if (!puedeGestionarRecurso(req.user, recurso)) {
      return res.status(403).json({
        ok: false,
        error: 'Solo la persona que subió el recurso o un administrador puede editarlo.',
      });
    }

    if (typeof req.body?.descripcion !== 'string') {
      return res.status(400).json({ ok: false, error: 'La descripción es obligatoria.' });
    }
    const descripcion = req.body.descripcion.trim();
    if (!descripcion) return res.status(400).json({ ok: false, error: 'La descripción no puede quedar vacía.' });
    if (descripcion.length > 1000) return res.status(400).json({ ok: false, error: 'La descripción no puede superar los 1000 caracteres.' });

    await referencia.update({ descripcion, actualizadoEn: new Date() });
    emitirEventoSistema({
      tipo: 'recurso_editado',
      mensaje: `Se actualizó la descripción de "${recurso.nombre || 'un recurso'}". Actualiza la página para ver los cambios.`,
      entidad: 'recurso',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { modulo: 'software_y_manuales' });
    res.json({ ok: true, mensaje: 'Descripción actualizada correctamente.', descripcion });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.delete('/api/admin/recursos/:id', verifyToken, requireModuloRag('software_y_manuales'), async (req, res) => {
  try {
    const referencia = db.collection('recursos').doc(req.params.id);
    const documento = await referencia.get();
    if (!documento.exists) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = documento.data();

    // Solo el Administrador o quien subió el recurso puede borrarlo. Los
    // recursos antiguos sin propietario registrado quedan reservados al
    // Administrador: no se puede demostrar quién los publicó.
    if (!puedeGestionarRecurso(req.user, recurso)) {
      return res.status(403).json({
        ok: false,
        error: 'Solo la persona que subió el recurso o un administrador puede eliminarlo.',
      });
    }

    // Los recursos se indexan en la categoría de software y manuales. Se lee
    // del documento, no del código, para que el borrado siga funcionando
    // aunque esa categoría se renombre.
    await rag.eliminarPorRecurso(req.params.id);
    const raiz = path.resolve(__dirname, '../storage');
    for (const archivo of [recurso.software, recurso.manual]) {
      if (!archivo?.rutaLocal) continue;
      const rutaArchivo = path.resolve(__dirname, '..', archivo.rutaLocal);
      await eliminarArchivoYCarpetasVacias(rutaArchivo, raiz);
    }
    await referencia.delete();
    res.json({ ok: true, mensaje: 'Recurso eliminado correctamente.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

function normalizarVersionesRecurso(recurso, recursoId) {
  if (Array.isArray(recurso.versiones) && recurso.versiones.length) return recurso.versiones;
  const tieneContenido = recurso.software || recurso.manual;
  if (!tieneContenido && !recurso.version) return [];
  const versionId = recurso.versionActivaId || `legacy-${recursoId}`;
  return [{
    id: versionId,
    version: recurso.version || 'v1.0',
    descripcion: recurso.descripcion || '',
    software: recurso.software || null,
    manual: recurso.manual || null,
    fechaPublicacion: recurso.fechaPublicacion || recurso.fechaCreacion || null,
    propietarioUid: recurso.propietarioUid || null,
    propietarioNombre: recurso.propietarioNombre || null,
    propietarioEmail: recurso.propietarioEmail || null,
    activo: true,
  }];
}

function recursoConVersionActiva(recurso, recursoId) {
  const versiones = normalizarVersionesRecurso(recurso, recursoId);
  const activa = versiones.find((v) => v.id === recurso.versionActivaId) || versiones.find((v) => v.activo) || versiones[versiones.length - 1] || null;
  return { versiones, activa };
}

app.get('/api/recursos/:id/versiones', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const tieneAcceso = await ragCategorias.puedeAccederModulo(req.user.rol, 'software_y_manuales');
    if (!tieneAcceso) return res.status(403).json({ ok: false, error: 'No tienes permiso para ver este recurso.' });
    const doc = await db.collection('recursos').doc(req.params.id).get();
    if (!doc.exists || doc.data().activo !== true) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = doc.data();
    const { versiones, activa } = recursoConVersionActiva(recurso, doc.id);
    res.json({
      ok: true,
      recurso: { id: doc.id, nombre: recurso.nombre, versionActivaId: activa?.id || recurso.versionActivaId || null },
      versiones: versiones.map((v) => ({ ...v, activo: v.id === (activa?.id || recurso.versionActivaId) })),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/recursos/:id/versiones', verifyToken, requireModuloRag('software_y_manuales'), uploadUnificado, async (req, res) => {
  try {
    const referencia = db.collection('recursos').doc(req.params.id);
    const doc = await referencia.get();
    if (!doc.exists || doc.data().activo !== true) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = doc.data();
    if (!puedeGestionarRecurso(req.user, recurso)) return res.status(403).json({ ok: false, error: 'Solo la persona que subió el recurso o un administrador puede agregar versiones.' });

    const archivos = req.files || {};
    if (!archivos.zip && !archivos.pdf) return res.status(400).json({ ok: false, error: 'Debes adjuntar un archivo PDF o un instalador para la nueva versión.' });
    const versionEtiqueta = String(req.body.version || '').trim();
    if (!versionEtiqueta) return res.status(400).json({ ok: false, error: 'La versión es obligatoria.' });

    const { versiones } = recursoConVersionActiva(recurso, doc.id);
    if (versiones.some((v) => String(v.version).toLowerCase() === versionEtiqueta.toLowerCase())) {
      return res.status(400).json({ ok: false, error: 'Ya existe una versión con ese nombre en este recurso.' });
    }

    const versionId = crypto.randomUUID();
    const fechaVersion = new Date();
    const descripcionFinal = String(req.body.descripcion || recurso.descripcion || `Manual técnico de ${recurso.nombre}`).trim() || recurso.descripcion || '';

    let softwareData = null;
    let manualData = null;

    if (archivos.zip && archivos.zip[0]) {
      const fileZip = archivos.zip[0];
      // La ruta se toma de donde multer guardó el archivo de verdad. Calcularla
      // aparte fallaba: multer arma la carpeta con req.body.nombre, que este
      // formulario no envía, y la descarga apuntaba a una carpeta inexistente.
      softwareData = { nombreArchivo: fileZip.filename, rutaLocal: path.relative(path.join(__dirname, '..'), fileZip.path) };
    }
    if (archivos.pdf && archivos.pdf[0]) {
      const filePdf = archivos.pdf[0];
      manualData = {
        nombreArchivo: filePdf.filename,
        rutaLocal: path.relative(path.join(__dirname, '..'), filePdf.path),
      };

      const buffer = await fs.promises.readFile(filePdf.path);
      const preparadoManual = await prepararContenidoIndexable({ buffer, nombreArchivo: filePdf.filename, extension: '.pdf' });
      const textoExtraido = preparadoManual.texto;
      if (!textoExtraido || !textoExtraido.trim()) throw new Error('No se pudo extraer texto del PDF.');
      const bloques = prepararFragmentos(preparadoManual);
      if (!bloques.length) throw new Error('El PDF no contiene suficiente texto para indexarlo.');

      const categoriaIngesta = await ragCategorias.obtenerOCrearCategoriaRecursos(req.user?.uid);
      const documentosValidos = await generarVectoresFragmentos({
        bloques,
        preparado: preparadoManual,
        nombreTitulo: recurso.nombre,
        base: { recursoId: req.params.id, nombreManual: recurso.nombre, version: versionEtiqueta, versionId },
      });
      if (!documentosValidos.length) throw new Error('No se pudo generar ningún embedding para el PDF.');
      await rag.indexarVectores(documentosValidos, { categoria: categoriaIngesta });
      await rag.activarVersionRecurso(req.params.id, versionEtiqueta);
      await referencia.update({ categoriaId: categoriaIngesta.id, categoriaNombre: categoriaIngesta.nombre, categoriaColeccion: categoriaIngesta.coleccion });
    } else {
      // No hay manual nuevo: desactivar vectores de versiones anteriores del recurso para que la IA no mezcle.
      await rag.desactivarObsoletosPorRecurso(req.params.id, '__ninguna__');
    }

    const nuevaVersion = {
      id: versionId,
      version: versionEtiqueta,
      descripcion: descripcionFinal,
      software: softwareData,
      manual: manualData,
      fechaPublicacion: fechaVersion,
      propietarioUid: req.user.uid,
      propietarioNombre: nombreUsuarioActual(req.user),
      propietarioEmail: req.user.email || null,
      activo: true,
    };

    const versionesActualizadas = versiones.map((v) => ({ ...v, activo: false }));
    versionesActualizadas.push(nuevaVersion);

    await referencia.update({
      versiones: versionesActualizadas,
      versionActivaId: versionId,
      version: versionEtiqueta,
      descripcion: descripcionFinal,
      software: softwareData,
      manual: manualData,
      fechaPublicacion: fechaVersion,
      actualizadoEn: new Date(),
    });

    emitirEventoSistema({
      tipo: 'recurso_version_creada',
      mensaje: `Se publicó una nueva versión de "${recurso.nombre}" (${versionEtiqueta}). Actualiza la página para ver los cambios.`,
      entidad: 'recurso',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { modulo: 'software_y_manuales' });

    res.json({ ok: true, mensaje: 'Nueva versión publicada e indexada correctamente.', version: nuevaVersion });
  } catch (error) {
    console.error('Error al crear versión de recurso:', error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/recursos/:id/versiones/:versionId/activar', verifyToken, requireModuloRag('software_y_manuales'), async (req, res) => {
  try {
    const referencia = db.collection('recursos').doc(req.params.id);
    const doc = await referencia.get();
    if (!doc.exists || doc.data().activo !== true) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = doc.data();
    if (!puedeGestionarRecurso(req.user, recurso)) return res.status(403).json({ ok: false, error: 'No tienes permiso para cambiar la versión activa.' });
    const { versiones } = recursoConVersionActiva(recurso, doc.id);
    const objetivo = versiones.find((v) => v.id === req.params.versionId);
    if (!objetivo) return res.status(404).json({ ok: false, error: 'Versión no encontrada.' });

    const versionesActualizadas = versiones.map((v) => ({ ...v, activo: v.id === objetivo.id }));
    await referencia.update({
      versiones: versionesActualizadas,
      versionActivaId: objetivo.id,
      version: objetivo.version || recurso.version,
      descripcion: objetivo.descripcion || recurso.descripcion || '',
      software: objetivo.software || null,
      manual: objetivo.manual || null,
      actualizadoEn: new Date(),
    });

    await rag.activarVersionRecurso(req.params.id, objetivo.version);

    emitirEventoSistema({
      tipo: 'recurso_version_activada',
      mensaje: `Se cambió la versión activa de "${recurso.nombre}" a ${objetivo.version}. Actualiza la página para ver los cambios.`,
      entidad: 'recurso',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { modulo: 'software_y_manuales' });

    res.json({ ok: true, mensaje: `Versión ${objetivo.version} activada correctamente.` });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.delete('/api/recursos/:id/versiones/:versionId', verifyToken, requireModuloRag('software_y_manuales'), async (req, res) => {
  try {
    const referencia = db.collection('recursos').doc(req.params.id);
    const doc = await referencia.get();
    if (!doc.exists || doc.data().activo !== true) return res.status(404).json({ ok: false, error: 'Recurso no encontrado.' });
    const recurso = doc.data();
    if (!puedeGestionarRecurso(req.user, recurso)) return res.status(403).json({ ok: false, error: 'No tienes permiso para eliminar versiones.' });
    const { versiones, activa } = recursoConVersionActiva(recurso, doc.id);
    const objetivo = versiones.find((v) => v.id === req.params.versionId);
    if (!objetivo) return res.status(404).json({ ok: false, error: 'Versión no encontrada.' });
    if (versiones.length <= 1) return res.status(400).json({ ok: false, error: 'No puedes eliminar la única versión del recurso.' });

    const raiz = path.resolve(__dirname, '../storage');
    for (const archivo of [objetivo.software, objetivo.manual]) {
      if (!archivo?.rutaLocal) continue;
      const rutaArchivo = path.resolve(__dirname, '..', archivo.rutaLocal);
      await eliminarArchivoYCarpetasVacias(rutaArchivo, raiz).catch(() => {});
    }

    await rag.eliminarPorRecursoVersion(req.params.id, objetivo.version);

    const restantes = versiones.filter((v) => v.id !== objetivo.id);
    let nuevaActiva = activa && activa.id !== objetivo.id ? activa : restantes[restantes.length - 1];
    const versionesActualizadas = restantes.map((v) => ({ ...v, activo: v.id === nuevaActiva.id }));

    await referencia.update({
      versiones: versionesActualizadas,
      versionActivaId: nuevaActiva.id,
      version: nuevaActiva.version || '',
      descripcion: nuevaActiva.descripcion || '',
      software: nuevaActiva.software || null,
      manual: nuevaActiva.manual || null,
      actualizadoEn: new Date(),
    });

    await rag.activarVersionRecurso(req.params.id, nuevaActiva.version);

    emitirEventoSistema({
      tipo: 'recurso_version_eliminada',
      mensaje: `Se eliminó una versión de "${recurso.nombre}". Actualiza la página para ver los cambios.`,
      entidad: 'recurso',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { modulo: 'software_y_manuales' });

    res.json({ ok: true, mensaje: `Versión ${objetivo.version} eliminada correctamente.` });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// ARCHIVOS COLABORATIVOS E INDEXACIÓN RAG
// ============================================================

// Eventos en vivo para usuarios activos (SSE). Cada conexión guarda el rol de
// quien la abrió para avisar solo a quien puede ver lo que cambió.
const clientesEventos = new Map();

// Decide si un rol puede recibir un evento:
// - modulo: el rol necesita acceso a ese módulo (p. ej. software_y_manuales).
// - categoriaId: el rol necesita esa categoría de archivos (los archivos sin
//   categoría se ven para todos, igual que en el listado).
// Sin restricción, el evento llega a todos. Se cachea por rol dentro de un
// mismo envío para no consultar los permisos una vez por conexión.
async function rolPuedeRecibirEvento(rol, { modulo, categoriaId, rol: soloRol } = {}, cache) {
  // Avisos dirigidos a un rol (por ejemplo, el cambio de sus permisos): solo
  // los reciben ese rol y los administradores.
  if (soloRol) return ragCategorias.esAdministrador(rol) || ragCategorias.normalizarClave(rol) === soloRol;
  if (!modulo && !categoriaId) return true;
  if (ragCategorias.esAdministrador(rol)) return true;
  const clave = rol || '';
  if (!cache.has(clave)) {
    cache.set(clave, (async () => {
      if (modulo && !(await ragCategorias.puedeAccederModulo(rol, modulo))) return false;
      if (categoriaId) {
        const permitidas = await ragCategorias.obtenerFuentesPermitidas(rol);
        return puedeVerArchivoEnCategoria({ categoriaId }, new Set(permitidas.map((item) => item.id)));
      }
      return true;
    })().catch((error) => {
      console.warn(`[EVENTOS] No se pudo comprobar el acceso del rol "${rol}": ${error.message}`);
      return false;
    }));
  }
  return cache.get(clave);
}

function emitirEventoSistema(evento, restriccion = {}) {
  const payload = `data: ${JSON.stringify({ ...evento, fecha: new Date().toISOString() })}\n\n`;
  const cache = new Map();
  for (const [cliente, usuario] of clientesEventos) {
    // Avisos personales (por ejemplo, la respuesta a una propuesta de anuncio).
    if (restriccion.uid && usuario.uid !== restriccion.uid) continue;
    rolPuedeRecibirEvento(usuario.rol, restriccion, cache).then((puede) => {
      if (!puede || !clientesEventos.has(cliente)) return;
      try {
        cliente.write(payload);
      } catch {
        clientesEventos.delete(cliente);
      }
    });
  }
}

app.get('/api/eventos', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ tipo: 'conectado', fecha: new Date().toISOString() })}\n\n`);

  const cliente = res;
  clientesEventos.set(cliente, { uid: req.user.uid, rol: req.user.rol });
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* noop */ }
  }, 30000);

  req.on('close', () => {
    clearInterval(heartbeat);
    clientesEventos.delete(cliente);
  });
});

function usuarioActivo(req, res) {
  if (req.user.estado !== 'activo') {
    res.status(403).json({ ok: false, error: 'Cuenta pendiente de aprobación.' });
    return false;
  }
  return true;
}

app.post('/api/archivos', verifyToken, (req, res, next) => {
  if (!usuarioActivo(req, res)) return;
  next();
}, recibirArchivoColaborativo, async (req, res) => {
  let referencia = null;
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: 'Debes seleccionar un archivo.' });

    // El tipo de conocimiento se resuelve contra las categorías dinámicas
    // de MongoDB. Si no se envía, se usa la categoría general. El rol de
    // quien sube se pasa para que la fuente quede ligada a ese rol.
    const categoria = await ragCategorias.resolverCategoriaParaIngesta(req.body.categoriaId, {
      creadoPor: req.user?.uid,
      rolCreador: req.user?.rol,
    });

    const rutaLocal = path.relative(path.join(__dirname, '..'), req.file.path);
    const versionArchivoActual = crypto.randomUUID();
    referencia = await db.collection('archivos').add({
      nombre: String(req.body.nombre || path.parse(req.file.originalname).name).trim(),
      nombreArchivo: req.file.originalname,
      rutaLocal,
      tipoMime: req.file.mimetype || 'application/octet-stream',
      tamano: req.file.size,
      extension: path.extname(req.file.originalname || '').toLowerCase(),
      // La categoría queda registrada en el documento para poder mover sus
      // vectores a la papelera correcta más adelante.
      categoriaId: categoria.id,
      categoriaNombre: categoria.nombre,
      categoriaColeccion: categoria.coleccion,
      categoriaColeccionPapelera: categoria.coleccionPapelera,
      propietarioUid: req.user.uid,
      propietarioNombre: [req.user.nombre, req.user.apellido].filter(Boolean).join(' ') || req.user.email,
      propietarioEmail: req.user.email,
      activo: true,
      estadoIndexacion: 'pendiente',
      versionArchivoActual,
      versiones: [{
        id: versionArchivoActual,
        nombreArchivo: req.file.originalname,
        rutaLocal,
        tipoMime: req.file.mimetype || 'application/octet-stream',
        tamano: req.file.size,
        extension: path.extname(req.file.originalname || '').toLowerCase(),
        fechaCreacion: new Date(),
        propietarioUid: req.user.uid,
        propietarioNombre: [req.user.nombre, req.user.apellido].filter(Boolean).join(' ') || req.user.email,
        activo: true,
      }],
      fechaCreacion: new Date(),
    });

    const preparado = await prepararContenidoIndexable({
      buffer: await fs.promises.readFile(req.file.path),
      nombreArchivo: req.file.originalname,
      extension: path.extname(req.file.originalname || '').toLowerCase(),
    });
    const bloques = prepararFragmentos(preparado);
    if (!bloques.length) {
      await referencia.update({ estadoIndexacion: 'sin_texto', actualizadoEn: new Date() });
      return res.status(201).json({ ok: true, archivo: { id: referencia.id }, mensaje: 'Archivo guardado. Este formato no contiene texto que pueda indexarse automáticamente.' });
    }

    const vectores = await generarVectoresFragmentos({
      bloques,
      preparado,
      nombreTitulo: req.file.originalname,
      base: {
        archivoId: referencia.id,
        versionArchivo: versionArchivoActual,
        versionId: versionArchivoActual,
        nombreArchivo: req.file.originalname,
        nombreManual: String(req.body.nombre || path.parse(req.file.originalname).name).trim(),
        // La categoría se graba en cada vector para auditar y aislar su origen.
        categoriaId: categoria.id,
        categoriaNombre: categoria.nombre,
      },
    });
    if (!vectores.length) throw new Error('No se pudo generar embeddings para el contenido del archivo.');
    // Los embeddings van a rag_documents, etiquetados con la categoría elegida.
    await rag.indexarVectores(vectores, { categoria });
    const fragmentosFallidos = bloques.length - vectores.length;
    if (fragmentosFallidos > 0) {
      console.warn(`[INGESTA] "${req.file.originalname}": ${fragmentosFallidos} de ${bloques.length} fragmentos no se pudieron indexar.`);
    }
    await referencia.update({
      estadoIndexacion: 'completada',
      fragmentosIndexados: vectores.length,
      totalFragmentos: bloques.length,
      fragmentosFallidos,
      actualizadoEn: new Date(),
    });
    emitirEventoSistema({
      tipo: 'archivo_subido',
      mensaje: `Se subió el archivo "${String(req.body.nombre || path.parse(req.file.originalname).name).trim()}". Actualiza la página para ver los cambios.`,
      entidad: 'archivo',
      entidadId: referencia.id,
      actorUid: req.user.uid,
    }, { categoriaId: categoria.id });
    res.status(201).json({
      ok: true,
      archivo: { id: referencia.id, categoriaId: categoria.id, categoriaNombre: categoria.nombre },
      mensaje: fragmentosFallidos > 0
        ? `Archivo guardado en "${categoria.nombre}", pero ${fragmentosFallidos} de ${bloques.length} fragmentos no se pudieron indexar. Vuelve a subirlo para completarlo.`
        : `Archivo guardado e indexado correctamente en "${categoria.nombre}" para el asistente IA.`,
    });
  } catch (error) {
    console.error('Error al cargar archivo colaborativo:', error);
    if (referencia) await referencia.update({ estadoIndexacion: 'error', errorIndexacion: error.message, actualizadoEn: new Date() }).catch(() => {});
    res.status(error.status || 500).json({ ok: false, error: error.message || 'No se pudo procesar el archivo.' });
  }
});

async function cargarArchivoParaActualizar(req, res, next) {
  try {
    if (!usuarioActivo(req, res)) return;
    const documento = await db.collection('archivos').doc(req.params.id).get();
    if (!documento.exists || documento.data().activo !== true || documento.data().eliminado === true) {
      return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    }
    const item = documento.data();
    if (!puedeGestionarArchivo(req.user, item)) {
      return res.status(403).json({ ok: false, error: 'Solo la persona que subió el archivo o un administrador puede actualizarlo.' });
    }

    const permitidas = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    const permitidasIds = new Set(permitidas.map((categoria) => categoria.id));
    if (!puedeVerArchivoEnCategoria(item, permitidasIds)) {
      return res.status(403).json({ ok: false, error: 'No tienes acceso a la categoría de este archivo.' });
    }

    next();
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || 'No se pudo validar el archivo.' });
  }
}

app.post(
  '/api/archivos/:id/actualizar',
  verifyToken,
  cargarArchivoParaActualizar,
  recibirArchivoColaborativo,
  async (req, res) => {
    const referencia = db.collection('archivos').doc(req.params.id);
    let lockAdquirido = false;
    let vectoresNuevosInsertados = false;
    let vectoresAnteriores = [];
    let archivoAnterior = null;
    const versionNueva = crypto.randomUUID();

    const limpiarArchivoNuevo = async () => {
      if (req.file?.path) {
        await eliminarArchivoYCarpetasVacias(
          req.file.path,
          path.resolve(__dirname, '../storage/archivos')
        );
      }
    };

    const quitarLock = async () => {
      if (lockAdquirido) {
        await referencia.update({
          actualizacionEnCurso: false,
          actualizacionEnCursoPor: FieldValue.delete(),
          actualizacionEnCursoEn: FieldValue.delete(),
        });
        lockAdquirido = false;
      }
    };

    try {
      if (!req.file) return res.status(400).json({ ok: false, error: 'Debes seleccionar el nuevo documento.' });
      const extensionesPermitidas = new Set([
        '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.vsdx',
        '.txt', '.rtf', '.odt', '.ods', '.odp', '.csv',
        '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp',
      ]);
      const extensionNueva = path.extname(req.file.originalname || '').toLowerCase();
      if (!extensionesPermitidas.has(extensionNueva)) {
        await limpiarArchivoNuevo();
        return res.status(400).json({ ok: false, error: 'Este formato de archivo no está permitido.' });
      }

      const bloqueo = await db.runTransaction(async (transaccion) => {
        const documento = await transaccion.get(referencia);
        if (!documento.exists) return 'Archivo no encontrado.';
        const item = documento.data();
        if (item.activo !== true || item.eliminado === true) return 'El archivo ya no está disponible.';
        if (!puedeGestionarArchivo(req.user, item)) return 'Solo la persona que subió el archivo o un administrador puede actualizarlo.';
        const creadoLock = parseFechaFirestore(item.actualizacionEnCursoEn);
        const lockVigente = item.actualizacionEnCurso === true
          && creadoLock
          && Date.now() - creadoLock.getTime() < 20 * 60 * 1000;
        if (lockVigente) return 'Este archivo ya se está actualizando. Inténtalo de nuevo en unos minutos.';

        transaccion.update(referencia, {
          actualizacionEnCurso: true,
          actualizacionEnCursoPor: req.user.uid,
          actualizacionEnCursoEn: new Date(),
        });
        return null;
      });
      if (bloqueo) {
        await limpiarArchivoNuevo();
        return res.status(bloqueo === 'Archivo no encontrado.' ? 404 : 409)
          .json({ ok: false, error: bloqueo });
      }
      lockAdquirido = true;

      const documentoActual = await referencia.get();
      if (!documentoActual.exists) throw new Error('El archivo dejó de existir durante la actualización.');
      archivoAnterior = documentoActual.data();
      const { categoria, error: errorCategoria } = await categoriaDelArchivo(archivoAnterior);
      if (errorCategoria || !categoria?.activa) {
        throw new Error(errorCategoria || 'La categoría del archivo está inactiva.');
      }

      const nombreArchivo = req.file.originalname;
      const nombre = String(archivoAnterior.nombre || path.parse(nombreArchivo).name).trim();
      const preparado = await prepararContenidoIndexable({
        buffer: await fs.promises.readFile(req.file.path),
        nombreArchivo,
        extension: extensionNueva,
      });
      const bloques = prepararFragmentos(preparado);
      const vectoresNuevos = await generarVectoresFragmentos({
        bloques,
        preparado,
        nombreTitulo: nombreArchivo,
        base: {
          archivoId: req.params.id,
          versionArchivo: versionNueva,
          versionId: versionNueva,
          nombreArchivo,
          nombreManual: nombre,
          categoriaId: categoria.id,
          categoriaNombre: categoria.nombre,
        },
      });
      if (bloques.length && !vectoresNuevos.length) {
        throw new Error('No se pudo generar embeddings para el nuevo documento.');
      }

      vectoresAnteriores = await rag.obtenerPorArchivo(req.params.id);
      if (vectoresNuevos.length) {
        vectoresNuevosInsertados = true;
        await rag.indexarVectores(vectoresNuevos, { categoria });
        await rag.desactivarObsoletosPorArchivo(req.params.id, versionNueva);
      } else {
        await rag.desactivarPorArchivo(req.params.id);
      }

      const rutaLocal = path.relative(path.join(__dirname, '..'), req.file.path);
      const versionesPrevias = Array.isArray(archivoAnterior.versiones) && archivoAnterior.versiones.length
        ? archivoAnterior.versiones
        : [{
            id: archivoAnterior.versionArchivoActual || crypto.randomUUID(),
            nombreArchivo: archivoAnterior.nombreArchivo,
            rutaLocal: archivoAnterior.rutaLocal,
            tipoMime: archivoAnterior.tipoMime || 'application/octet-stream',
            tamano: archivoAnterior.tamano || 0,
            extension: archivoAnterior.extension || '',
            fechaCreacion: archivoAnterior.fechaCreacion || archivoAnterior.actualizadoEn || new Date(),
            propietarioUid: archivoAnterior.propietarioUid || null,
            propietarioNombre: archivoAnterior.propietarioNombre || null,
            activo: true,
          }];
      const versionesActualizadas = versionesPrevias.map((v) => ({ ...v, activo: false }));
      versionesActualizadas.push({
        id: versionNueva,
        nombreArchivo,
        rutaLocal,
        tipoMime: req.file.mimetype || 'application/octet-stream',
        tamano: req.file.size,
        extension: extensionNueva,
        fechaCreacion: new Date(),
        propietarioUid: req.user.uid,
        propietarioNombre: nombreUsuarioActual(req.user),
        activo: true,
      });

      await referencia.update({
        nombreArchivo,
        rutaLocal,
        tipoMime: req.file.mimetype || 'application/octet-stream',
        tamano: req.file.size,
        extension: extensionNueva,
        estadoIndexacion: vectoresNuevos.length ? 'completada' : 'sin_texto',
        fragmentosIndexados: vectoresNuevos.length,
        fuenteParser: preparado.fuenteParser,
        modeloParser: preparado.modeloParser || null,
        versionArchivoActual: versionNueva,
        versiones: versionesActualizadas,
        actualizadoEn: new Date(),
        actualizadoPor: req.user.uid,
        actualizadoPorNombre: nombreUsuarioActual(req.user),
        actualizacionEnCurso: false,
        actualizacionEnCursoPor: FieldValue.delete(),
        actualizacionEnCursoEn: FieldValue.delete(),
      });
      lockAdquirido = false;

      if (archivoAnterior.rutaLocal) {
        const raizArchivos = path.resolve(__dirname, '../storage/archivos');
        const rutaAnterior = path.resolve(__dirname, '..', archivoAnterior.rutaLocal);
        if (!rutaAnterior.startsWith(`${raizArchivos}${path.sep}`)) {
          console.error(`[ARCHIVOS] Se conservó una ruta anterior fuera del almacenamiento permitido (archivo ${req.params.id}).`);
        } else if (rutaAnterior !== path.resolve(req.file.path)) {
          try {
            await eliminarArchivoYCarpetasVacias(rutaAnterior, raizArchivos);
          } catch (error) {
            console.error(`[ARCHIVOS] El documento se actualizó, pero no se pudo retirar el archivo anterior (${req.params.id}):`, error.message);
          }
        }
      }

      emitirEventoSistema({
        tipo: 'archivo_actualizado',
        mensaje: `Se actualizó el archivo "${nombre}". Actualiza la página para ver los cambios.`,
        entidad: 'archivo',
        entidadId: req.params.id,
        actorUid: req.user.uid,
      }, { categoriaId: categoria.id });
      res.json({
        ok: true,
        archivo: { id: req.params.id, nombreArchivo, categoriaId: categoria.id },
        mensaje: vectoresNuevos.length
          ? `Documento reemplazado e indexado correctamente en "${categoria.nombre}" para el asistente IA.`
          : 'Documento reemplazado. El formato no contiene texto que pueda indexarse automáticamente.',
      });
    } catch (error) {
      // Si el reemplazo falla a mitad de camino, se retiran los vectores nuevos
      // y se devuelven los anteriores tal como estaban (incluido su `activo`).
      if (vectoresNuevosInsertados) {
        try {
          await rag.eliminarPorArchivoVersion(req.params.id, versionNueva);
        } catch (errorLimpieza) {
          console.error(`[ARCHIVOS] No se pudieron retirar los nuevos vectores tras un fallo (${req.params.id}):`, errorLimpieza.message);
        }
      }
      if (vectoresAnteriores.length) {
        try {
          await rag.restaurarVectores(vectoresAnteriores);
        } catch (errorRestauracion) {
          console.error(`[ARCHIVOS] No se pudieron restaurar todos los vectores anteriores (${req.params.id}):`, errorRestauracion.message);
        }
      }
      if (lockAdquirido) {
        try {
          const camposAnteriores = [
            'nombreArchivo',
            'rutaLocal',
            'tipoMime',
            'tamano',
            'extension',
            'estadoIndexacion',
            'fragmentosIndexados',
            'fuenteParser',
            'modeloParser',
            'actualizadoEn',
            'actualizadoPor',
            'actualizadoPorNombre',
          ];
          const restauracion = Object.fromEntries(camposAnteriores.map((campo) => [
            campo,
            Object.prototype.hasOwnProperty.call(archivoAnterior || {}, campo)
              ? archivoAnterior[campo]
              : FieldValue.delete(),
          ]));
          await referencia.update({
            ...restauracion,
            actualizacionEnCurso: false,
            actualizacionEnCursoPor: FieldValue.delete(),
            actualizacionEnCursoEn: FieldValue.delete(),
          });
          lockAdquirido = false;
        } catch (errorRestauracion) {
          console.error(`[ARCHIVOS] No se pudieron restaurar los metadatos anteriores (${req.params.id}):`, errorRestauracion.message);
        }
      }
      try {
        await limpiarArchivoNuevo();
      } catch (errorLimpieza) {
        console.error(`[ARCHIVOS] No se pudo retirar el archivo temporal de reemplazo (${req.params.id}):`, errorLimpieza.message);
      }
      try {
        await quitarLock();
      } catch (errorLock) {
        console.error(`[ARCHIVOS] No se pudo liberar el bloqueo de actualización (${req.params.id}):`, errorLock.message);
      }
      console.error(`[ARCHIVOS] Error al actualizar el archivo ${req.params.id}:`, error.message);
      res.status(error.status || 500).json({ ok: false, error: error.message || 'No se pudo reemplazar el documento.' });
    }
  }
);

// Un archivo solo se lista y se descarga si su categoría está entre las
// fuentes permitidas para el rol. Así, quitarle una categoría a un rol en
// Conocimiento y permisos por rol le oculta también los archivos.
//
// Los archivos antiguos sin categoría registrada se muestran a todos, para
// no dejarlos inaccesibles.
function puedeVerArchivoEnCategoria(archivo, categoriasPermitidas) {
  const id = archivo?.categoriaId;
  if (!id) return true;
  return categoriasPermitidas.has(id);
}

app.get('/api/archivos', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const permitidas = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    const permitidasIds = new Set(permitidas.map((categoria) => categoria.id));

    const snapshot = await db.collection('archivos').where('activo', '==', true).get();
    const archivos = snapshot.docs
      .map((documento) => ({ id: documento.id, ...documento.data() }))
      .filter((archivo) => archivo.eliminado !== true)
      .filter((archivo) => puedeVerArchivoEnCategoria(archivo, permitidasIds));

    res.json({ ok: true, archivos });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/archivos/:id/download', verifyToken, auditoria.auditarDescarga('archivo'), async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const documento = await db.collection('archivos').doc(req.params.id).get();
    if (!documento.exists || documento.data().activo !== true || documento.data().eliminado === true) return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    const item = documento.data();

    // Misma regla que el listado: la categoría del archivo tiene que estar
    // permitida para el rol, o el archivo no existe para ese usuario.
    const permitidas = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    const permitidasIds = new Set(permitidas.map((categoria) => categoria.id));
    if (!puedeVerArchivoEnCategoria(item, permitidasIds)) {
      return res.status(403).json({
        ok: false,
        error: 'No tienes acceso a esta categoría de información.',
      });
    }

    const raizArchivos = path.resolve(__dirname, '../storage/archivos');
    const rutaArchivo = path.resolve(__dirname, '..', item.rutaLocal);
    if (!rutaArchivo.startsWith(`${raizArchivos}${path.sep}`) || !fs.existsSync(rutaArchivo)) return res.status(404).json({ ok: false, error: 'El archivo ya no está disponible en el servidor.' });
    res.download(rutaArchivo, item.nombreArchivo);
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

const DIAS_RETENCION_PAPELERA = 30;
const MS_RETENCION_PAPELERA = DIAS_RETENCION_PAPELERA * 24 * 60 * 60 * 1000;

function parseFechaFirestore(valor) {
  if (!valor) return null;
  if (valor instanceof Date) return Number.isNaN(valor.getTime()) ? null : valor;
  if (typeof valor.toDate === 'function') {
    const fecha = valor.toDate();
    return Number.isNaN(fecha.getTime()) ? null : fecha;
  }
  if (typeof valor === 'object') {
    const segundos = valor._seconds ?? valor.seconds;
    if (typeof segundos === 'number') return new Date(segundos * 1000);
  }
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

function fechaAISO(valor) {
  const fecha = parseFechaFirestore(valor);
  return fecha ? fecha.toISOString() : null;
}

function nombreUsuarioActual(user) {
  return [user?.nombre, user?.apellido].filter(Boolean).join(' ') || user?.email || 'Usuario';
}

function puedeGestionarArchivo(user, item) {
  return ragCategorias.esAdministrador(user.rol) || item.propietarioUid === user.uid;
}

// Devuelve la categoría de un archivo. Si el documento no tiene categoría
// registrada se usa la general, que es la que usa el sistema desde su inicio.
async function categoriaDelArchivo(item) {
  const id = item?.categoriaId || ragCategorias.CATEGORIA_POR_DEFECTO;
  const categoria = await ragCategorias.obtenerCategoria(id);
  if (!categoria) {
    return { categoria: null, error: `La categoría "${id}" no existe o ya no está disponible.` };
  }
  return { categoria };
}

async function moverArchivoAPapelera(id, user) {
  const referencia = db.collection('archivos').doc(id);
  const documento = await referencia.get();
  if (!documento.exists) return { id, ok: false, error: 'Archivo no encontrado.' };
  const item = documento.data();
  if (item.eliminado === true) return { id, ok: false, error: 'El archivo ya está en la papelera.' };
  const fechaInicioActualizacion = parseFechaFirestore(item.actualizacionEnCursoEn);
  const actualizacionVigente = item.actualizacionEnCurso === true
    && fechaInicioActualizacion
    && Date.now() - fechaInicioActualizacion.getTime() < 20 * 60 * 1000;
  if (actualizacionVigente) return { id, ok: false, error: 'El archivo se está actualizando. Inténtalo de nuevo en unos minutos.' };
  if (!puedeGestionarArchivo(user, item)) return { id, ok: false, error: 'Solo puedes eliminar archivos que tú subiste.' };

  // Los vectores pasan de rag_documents a rag_documents_trash: así el
  // contenido borrado deja de estar en la colección que consulta la IA.
  try {
    await rag.moverArchivoAPapelera(id);
  } catch (falloMigracion) {
    // Si los vectores no salen del buscador, el contenido seguiría
    // respondiendo en el chat. No se marca el archivo como eliminado para no
    // romper la promesa de que la papelera saca el conocimiento de circulación.
    console.error(`[PAPELERA] Error al retirar vectores del archivo ${id}:`, falloMigracion.message);
    return {
      id,
      ok: false,
      error:
        'No se pudo retirar el contenido del buscador, por lo que el archivo no se movió a la papelera. Inténtalo de nuevo.',
    };
  }

  await referencia.update({
    eliminado: true,
    eliminadoPor: user.uid,
    eliminadoPorNombre: nombreUsuarioActual(user),
    eliminadoEn: new Date(),
  });
  return { id, ok: true };
}

async function restaurarArchivoDePapelera(id) {
  const documento = await db.collection('archivos').doc(id).get();
  if (!documento.exists) return { id, ok: false, error: 'Elemento no encontrado.' };

  const item = documento.data();

  // Un archivo puede estar en la papelera por dos motivos muy distintos:
  // porque alguien lo borró, o porque se desactivó toda su categoría. En el
  // segundo caso la operación era de colección, así que no se deshace archivo
  // por archivo: se reactiva la categoría completa desde Conocimiento y
  // permisos por rol. Permitirlo aquí dejaría la categoría a medias, con
  // algunos archivos dentro y otros fuera.
  if (item.eliminadoPorCategoria === true) {
    return {
      id,
      ok: false,
      error:
        'Este archivo se mandó a la papelera al desactivar toda su categoría. Reactívala desde Conocimiento y permisos por rol.',
    };
  }

  try {
    await rag.restaurarArchivoDesdePapelera(id);
  } catch (falloRestauracion) {
    console.error(`[PAPELERA] Error al restaurar vectores del archivo ${id}:`, falloRestauracion.message);
    return {
      id,
      ok: false,
      error:
        'No se pudo devolver el contenido al buscador, por lo que el archivo sigue en la papelera. Inténtalo de nuevo.',
    };
  }

  await db.collection('archivos').doc(id).update({
    eliminado: false,
    eliminadoPor: null,
    eliminadoPorNombre: null,
    eliminadoEn: null,
  });
  return { id, ok: true };
}

async function eliminarArchivoPermanentemente(id, data) {
  try {
    await rag.eliminarArchivoPermanente(id);
  } catch (error) {
    console.error(`[PAPELERA] No se pudieron eliminar los vectores de ${id}:`, error.message);
    return {
      id,
      ok: false,
      error: 'No se pudo eliminar el contenido del buscador. Inténtalo de nuevo.',
    };
  }
  if (data?.rutaLocal) {
    const raizArchivos = path.resolve(__dirname, '../storage/archivos');
    const rutaArchivo = path.resolve(__dirname, '..', data.rutaLocal);
    await eliminarArchivoYCarpetasVacias(rutaArchivo, raizArchivos);
  }
  await db.collection('archivos').doc(id).delete();
  return { id, ok: true };
}

async function purgarPapeleraExpirada() {
  const snapshot = await db.collection('archivos').where('eliminado', '==', true).get();
  const ahora = Date.now();
  let purgados = 0;
  for (const doc of snapshot.docs) {
    const data = doc.data();
    // Los archivos que están en la papelera porque su categoría está
    // desactivada NO se purgan: si al reactivarla el Administrador espera
    // encontrarlos, no deben desaparecer por estar un mes desactivada.
    if (data.eliminadoPorCategoria === true) continue;
    const fecha = parseFechaFirestore(data.eliminadoEn);
    if (!fecha || ahora - fecha.getTime() < MS_RETENCION_PAPELERA) continue;
    try {
      await eliminarArchivoPermanentemente(doc.id, data);
      purgados += 1;
    } catch (error) {
      console.error(`[PAPELERA] No se pudo purgar ${doc.id}:`, error.message);
    }
  }
  if (purgados) console.log(`[PAPELERA] Se eliminaron ${purgados} archivo(s) con más de ${DIAS_RETENCION_PAPELERA} días.`);
  return purgados;
}

function normalizarVersionesArchivo(item, archivoId) {
  if (Array.isArray(item.versiones) && item.versiones.length) return item.versiones;
  return [{
    id: item.versionArchivoActual || `legacy-${archivoId}`,
    nombreArchivo: item.nombreArchivo,
    rutaLocal: item.rutaLocal,
    tipoMime: item.tipoMime || 'application/octet-stream',
    tamano: item.tamano || 0,
    extension: item.extension || '',
    fechaCreacion: item.fechaCreacion || item.actualizadoEn || null,
    propietarioUid: item.propietarioUid || null,
    propietarioNombre: item.propietarioNombre || null,
    activo: true,
  }];
}

app.get('/api/archivos/:id/versiones', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const doc = await db.collection('archivos').doc(req.params.id).get();
    if (!doc.exists || doc.data().activo !== true || doc.data().eliminado === true) return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    const item = doc.data();
    const permitidas = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    const permitidasIds = new Set(permitidas.map((c) => c.id));
    if (!puedeVerArchivoEnCategoria(item, permitidasIds) && !puedeGestionarArchivo(req.user, item)) {
      return res.status(403).json({ ok: false, error: 'No tienes acceso a este archivo.' });
    }
    const versiones = normalizarVersionesArchivo(item, doc.id);
    const activaId = item.versionArchivoActual || versiones.find((v) => v.activo)?.id || versiones[versiones.length - 1]?.id;
    res.json({
      ok: true,
      archivo: { id: doc.id, nombre: item.nombre, versionArchivoActual: activaId },
      versiones: versiones.map((v) => ({ ...v, activo: v.id === activaId })),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/archivos/:id/versiones/:versionId/activar', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const referencia = db.collection('archivos').doc(req.params.id);
    const doc = await referencia.get();
    if (!doc.exists || doc.data().activo !== true || doc.data().eliminado === true) return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    const item = doc.data();
    if (!puedeGestionarArchivo(req.user, item)) return res.status(403).json({ ok: false, error: 'Solo la persona que subió el archivo o un administrador puede cambiar versiones.' });

    const versiones = normalizarVersionesArchivo(item, doc.id);
    const objetivo = versiones.find((v) => v.id === req.params.versionId);
    if (!objetivo) return res.status(404).json({ ok: false, error: 'Versión no encontrada.' });

    const versionesActualizadas = versiones.map((v) => ({ ...v, activo: v.id === objetivo.id }));
    await referencia.update({
      versionArchivoActual: objetivo.id,
      versiones: versionesActualizadas,
      nombreArchivo: objetivo.nombreArchivo,
      rutaLocal: objetivo.rutaLocal,
      tipoMime: objetivo.tipoMime || item.tipoMime,
      tamano: objetivo.tamano || 0,
      extension: objetivo.extension || item.extension || '',
      actualizadoEn: new Date(),
      actualizadoPor: req.user.uid,
      actualizadoPorNombre: nombreUsuarioActual(req.user),
    });

    await rag.activarVersionArchivo(req.params.id, objetivo.id);

    emitirEventoSistema({
      tipo: 'archivo_version_activada',
      mensaje: `Se cambió la versión activa de "${item.nombre || item.nombreArchivo}". Actualiza la página para ver los cambios.`,
      entidad: 'archivo',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { categoriaId: item.categoriaId });

    res.json({ ok: true, mensaje: 'Versión activada correctamente.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.delete('/api/archivos/:id/versiones/:versionId', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const referencia = db.collection('archivos').doc(req.params.id);
    const doc = await referencia.get();
    if (!doc.exists || doc.data().activo !== true || doc.data().eliminado === true) return res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
    const item = doc.data();
    if (!puedeGestionarArchivo(req.user, item)) return res.status(403).json({ ok: false, error: 'Solo la persona que subió el archivo o un administrador puede eliminar versiones.' });

    const versiones = normalizarVersionesArchivo(item, doc.id);
    if (versiones.length <= 1) return res.status(400).json({ ok: false, error: 'No puedes eliminar la única versión del archivo.' });
    const objetivo = versiones.find((v) => v.id === req.params.versionId);
    if (!objetivo) return res.status(404).json({ ok: false, error: 'Versión no encontrada.' });

    const raizArchivos = path.resolve(__dirname, '../storage/archivos');
    if (objetivo.rutaLocal) {
      const rutaArchivo = path.resolve(__dirname, '..', objetivo.rutaLocal);
      await eliminarArchivoYCarpetasVacias(rutaArchivo, raizArchivos).catch(() => {});
    }

    await rag.eliminarPorArchivoVersion(req.params.id, objetivo.id);

    const restantes = versiones.filter((v) => v.id !== objetivo.id);
    const activaId = item.versionArchivoActual;
    let nuevaActiva = activaId !== objetivo.id ? restantes.find((v) => v.id === activaId) : null;
    if (!nuevaActiva) nuevaActiva = restantes[restantes.length - 1];
    const versionesActualizadas = restantes.map((v) => ({ ...v, activo: v.id === nuevaActiva.id }));

    await referencia.update({
      versiones: versionesActualizadas,
      versionArchivoActual: nuevaActiva.id,
      nombreArchivo: nuevaActiva.nombreArchivo,
      rutaLocal: nuevaActiva.rutaLocal,
      tipoMime: nuevaActiva.tipoMime || item.tipoMime,
      tamano: nuevaActiva.tamano || 0,
      extension: nuevaActiva.extension || item.extension || '',
      actualizadoEn: new Date(),
    });

    await rag.activarVersionArchivo(req.params.id, nuevaActiva.id);

    emitirEventoSistema({
      tipo: 'archivo_version_eliminada',
      mensaje: `Se eliminó una versión de "${item.nombre || item.nombreArchivo}". Actualiza la página para ver los cambios.`,
      entidad: 'archivo',
      entidadId: req.params.id,
      actorUid: req.user.uid,
    }, { categoriaId: item.categoriaId });

    res.json({ ok: true, mensaje: 'Versión eliminada correctamente.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/archivos/lote/eliminar', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Selecciona al menos un archivo.' });
    const resultados = [];
    for (const id of ids) resultados.push(await moverArchivoAPapelera(id, req.user));
    const procesados = resultados.filter((item) => item.ok).length;
    const fallidos = resultados.filter((item) => !item.ok);
    const partes = [];
    if (procesados) {
      partes.push(`${procesados} archivo${procesados === 1 ? '' : 's'} enviado${procesados === 1 ? '' : 's'} a la papelera. El contenido no estará disponible para la IA.`);
    } else {
      partes.push('No se pudo enviar ningún archivo a la papelera.');
    }
    if (fallidos.length) {
      const motivos = fallidos.slice(0, 3).map((item) => String(item.error || 'Error desconocido').replace(/[.;]+$/, '')).join('; ');
      partes.push(`${fallidos.length} archivo${fallidos.length === 1 ? '' : 's'} no se pudo${fallidos.length === 1 ? '' : 'n'} enviar${fallidos.length === 1 ? '' : 'n'}${motivos ? `: ${motivos}` : ''}.`);
    }
    res.json({
      ok: procesados > 0 && fallidos.length === 0,
      procesados,
      fallidos,
      mensaje: partes.join(' '),
      error: fallidos.length ? 'Algunos archivos no pudieron enviarse a la papelera.' : undefined,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// ECLIPSE TOUCH - ENLACES COMPARTIDOS
// Cualquier usuario activo publica un enlace indicando el pozo,
// el lote y la URL. Puede haber varios enlaces y cada usuario
// edita o elimina el suyo; los administradores pueden con todos.
// ============================================================

function validarUrl(texto) {
  const valor = String(texto || '').replace(/[\u0000-\u0020\u007F-\u00A0\u2000-\u200F\u2028\u2029\u202F\u205F\u3000\uFEFF]+/g, '').trim();
  try {
    const url = new URL(valor);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString();
  } catch (error) {
    console.log(`[validarUrl] rechazada: ${JSON.stringify(valor)} (original: ${JSON.stringify(String(texto || ''))})`);
    return '';
  }
}

app.get('/api/monitoreo', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const snapshot = await db.collection('monitoreoPozos').orderBy('fechaCreacion', 'desc').get();
    const enlaces = snapshot.docs.map((documento) => ({ id: documento.id, ...documento.data() }));
    res.json({ ok: true, enlaces });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/monitoreo', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const nombrePozo = String(req.body.nombrePozo || '').trim();
    const lote = String(req.body.lote || '').trim();
    const descripcion = String(req.body.descripcion || '').trim();
    const link = validarUrl(req.body.link);
    if (!nombrePozo) return res.status(400).json({ ok: false, error: 'El nombre del pozo es obligatorio.' });
    if (!lote) return res.status(400).json({ ok: false, error: 'El lote es obligatorio.' });
    if (!link) return res.status(400).json({ ok: false, error: 'Ingresa un enlace válido que empiece con http:// o https://.' });
    const referencia = await db.collection('monitoreoPozos').add({
      nombrePozo,
      lote,
      descripcion,
      link,
      propietarioUid: req.user.uid,
      propietarioNombre: [req.user.nombre, req.user.apellido].filter(Boolean).join(' ') || req.user.email,
      propietarioEmail: req.user.email,
      activo: true,
      fechaCreacion: new Date(),
      actualizadoEn: new Date(),
    });
    res.status(201).json({ ok: true, enlace: { id: referencia.id, nombrePozo, lote, descripcion, link } });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/monitoreo/:id', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const referencia = db.collection('monitoreoPozos').doc(req.params.id);
    const documento = await referencia.get();
    if (!documento.exists) return res.status(404).json({ ok: false, error: 'Enlace no encontrado.' });
    const item = documento.data();
    const esAdministrador = ragCategorias.esAdministrador(req.user.rol);
    if (!esAdministrador && item.propietarioUid !== req.user.uid) return res.status(403).json({ ok: false, error: 'Solo puedes editar enlaces que tú publicaste.' });
    const datos = {
      nombrePozo: String(req.body.nombrePozo ?? item.nombrePozo ?? '').trim(),
      lote: String(req.body.lote ?? item.lote ?? '').trim(),
      descripcion: String(req.body.descripcion ?? item.descripcion ?? '').trim(),
      link: validarUrl(req.body.link ?? item.link),
    };
    if (!datos.nombrePozo) return res.status(400).json({ ok: false, error: 'El nombre del pozo es obligatorio.' });
    if (!datos.lote) return res.status(400).json({ ok: false, error: 'El lote es obligatorio.' });
    if (!datos.link) return res.status(400).json({ ok: false, error: 'Ingresa un enlace válido.' });
    await referencia.update({ ...datos, actualizadoEn: new Date() });
    res.json({ ok: true, enlace: { id: req.params.id, ...datos } });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.delete('/api/monitoreo/:id', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const referencia = db.collection('monitoreoPozos').doc(req.params.id);
    const documento = await referencia.get();
    if (!documento.exists) return res.status(404).json({ ok: false, error: 'Enlace no encontrado.' });
    const item = documento.data();
    const esAdministrador = ragCategorias.esAdministrador(req.user.rol);
    if (!esAdministrador && item.propietarioUid !== req.user.uid) return res.status(403).json({ ok: false, error: 'Solo puedes eliminar enlaces que tú publicaste.' });
    await referencia.delete();
    res.json({ ok: true, mensaje: 'Enlace eliminado correctamente.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// CHATBOT RAG - STREAMING
// ============================================================

// La colección de Starlink se lee en cada pregunta. Cambia poco y es pequeña,
// así que se cachea un minuto y se invalida al crear/editar/eliminar un kit.
let cacheStarlinkBot = { datos: null, expira: 0 };
const TTL_CACHE_STARLINK_MS = Number(process.env.STARLINK_CACHE_TTL_MS || 60000);

async function obtenerDatosStarlink({ usarCache = true } = {}) {
  const ahora = Date.now();
  if (usarCache && cacheStarlinkBot.datos && ahora < cacheStarlinkBot.expira) {
    return cacheStarlinkBot.datos;
  }
  const datos = await getDB()
    .collection('starlink_bot')
    .find({}, { projection: { embedding: 0 } })
    .maxTimeMS(Number(process.env.STARLINK_MAX_TIME_MS || 4000))
    .toArray();
  // Los kits con monto 0 cuentan como pagados también para el asistente,
  // aunque en MongoDB hayan quedado guardados como no pagados.
  datos.forEach((pozo) => {
    if (montoEnCero(pozo)) pozo.estadoPago = 'pagado';
  });
  cacheStarlinkBot = { datos, expira: ahora + TTL_CACHE_STARLINK_MS };
  return datos;
}

function invalidarCacheStarlink() {
  cacheStarlinkBot = { datos: null, expira: 0 };
}

app.post(
  '/api/chat',
  verifyToken,
  async (req, res) => {
    const inicioTotal =
      Date.now();

    let streamIniciado =
      false;

    try {
      const {
        pregunta,
        contextoConversacion,
      } = req.body;

      // --------------------------------------------------------
      // VALIDACIÓN
      // --------------------------------------------------------

      if (
        !pregunta ||
        !pregunta.trim()
      ) {
        return res.status(400).json({
          ok: false,
          error:
            'La pregunta es requerida'
        });
      }

      const preguntaLimpia =
        pregunta.trim();
      const contextoUsuario = Array.isArray(contextoConversacion)
        ? contextoConversacion
          .filter((mensaje) => typeof mensaje === 'string')
          .map((mensaje) => mensaje.trim().slice(0, 500))
          .filter(Boolean)
          .slice(-6)
        : [];

      // Registro de auditoría anónimo (sin la pregunta ni el usuario): se
      // guarda cuando termina la respuesta.
      auditoria.observarConsulta(res, inicioTotal);

      // --------------------------------------------------------
      // FILTRO DETERMINISTA DE ALCANCE (antes de llamar al modelo)
      // --------------------------------------------------------

      const CIERRE_SIN_CODIGO =
        'No dispongo de scripts ni código programable en la documentación técnica de North Services.';

      const normalizar = t => t
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

      const pNorm = normalizar(preguntaLimpia);

      // Se compara por PALABRAS COMPLETAS, no por fragmentos: con includes()
      // "funciona" contenía "funcion", "formulario" contenía "formula" y
      // "transacciones" contenía "acciones", y se bloqueaban preguntas válidas
      // como "¿para qué funciona el Drilling Merger?".
      const escaparRegex = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tieneTermino = (texto, termino) =>
        new RegExp(`(^|[^a-z0-9])${escaparRegex(termino)}([^a-z0-9]|$)`).test(texto);

      // Términos que por sí solos indican programación.
      const terminosProgramacion = [
        'script', 'scripts', 'python', 'javascript', 'java', 'sql',
        'bash', 'powershell', 'html', 'css', 'json', 'algoritmo',
        'algoritmos', 'pandas', 'numpy', 'react', 'nodejs', 'node.js',
        'backend', 'frontend', 'pseudocodigo', 'diagrama de flujo',
        'hazme un programa', 'escribe un programa'
      ];
      // Palabras con doble sentido en la empresa (código de un equipo, programa
      // de mantenimiento, para qué funciona un software, formulario...): solo
      // cuentan como pedido de código si van con un verbo de crear/escribir.
      const pideCrearCodigo =
        /(^|[^a-z0-9])(escrib\w*|hazme|haz|genera\w*|crea|crear|creame|desarroll\w*|programame|codifica\w*|implementa\w*)[^a-z0-9](.{0,40}[^a-z0-9])?(codigo|programa|funcion|clase|formula|calculadora|macro|base de datos)([^a-z0-9]|$)/;

      const pideCodigo =
        terminosProgramacion.some(t => tieneTermino(pNorm, t)) ||
        pideCrearCodigo.test(pNorm);

      // Starlink como compañía (fundación/historia/etc.) y otros
      // temas generales de conocimiento externo.
      const fueraDeAlcance = [
        'cuando se fundo', 'cuando fue fundada', 'cuando fue fundado', 'fecha de fundacion',
        'quien fundo', 'historia de starlink', 'fundada en', 'fundado en',
        'starlink fue', 'starlink es una empresa', 'satelite', 'satelites', 'cobertura',
        'orbital', 'musk', 'elon musk', 'spacex',
        'presidente de', 'ceo de', 'biografia',
        'fibonacci', 'ecuacion', 'derivada', 'teorema',
        'capital de', 'presidente de mexico', 'loteria',
        'horoscopo', 'receta de', 'futbol', 'clima de', 'precio del dolar', 'tipo de cambio',
        'bitcoin', 'bolsa de valores', 'precio de las acciones', 'personas famosas'
      ].some(t => tieneTermino(pNorm, t));

      if (pideCodigo || fueraDeAlcance) {
        const mensajeFuera = pideCodigo && !fueraDeAlcance
          ? CIERRE_SIN_CODIGO
          : await construirCierreFueraDeAlcance();
        res.locals.auditoriaResultado = 'fuera_de_alcance';

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders && res.flushHeaders();

        res.write(
          `data: ${JSON.stringify({
            tipo: 'texto',
            texto: mensajeFuera
          })}\n\n`
        );

        res.write(
          `data: ${JSON.stringify({ tipo: 'fin' })}\n\n`
        );

        log.info(
          `[CHAT] Consulta fuera de alcance bloqueada: "${preguntaLimpia}"`
        );

        return res.end();
      }

      if (
        req.user.estado !==
        'activo'
      ) {
        return res.status(403).json({
          ok: false,
          error:
            'El administrador aún no ha habilitado su cuenta para el sistema.'
        });
      }

      // --------------------------------------------------------
      // SSE
      // --------------------------------------------------------

      res.setHeader(
        'Content-Type',
        'text/event-stream; charset=utf-8'
      );

      res.setHeader(
        'Cache-Control',
        'no-cache, no-transform'
      );

      res.setHeader(
        'Connection',
        'keep-alive'
      );

      res.setHeader(
        'X-Accel-Buffering',
        'no'
      );

      if (
        res.flushHeaders
      ) {
        res.flushHeaders();
      }

      streamIniciado =
        true;

      const enviarEvento =
        (datos) => {
          if (
            !res.writableEnded
          ) {
            res.write(
              `data: ${JSON.stringify(datos)}\n\n`
            );
          }
        };

      // Se activa si el usuario cierra el chat antes de terminar la respuesta:
      // Gemini/Ollama dejan de generar y no se intenta ningún respaldo.
      const cancelacion = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) cancelacion.abort();
      });

      enviarEvento({
        tipo:
          'estado',

        mensaje:
          'Analizando consulta...'
      });

      const mensajeSocial = normalizar(preguntaLimpia)
        .replace(/[¡!¿?,.]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const esMensajeSocialBreve = /^(?:(?:hola+|hey|saludos|buenos dias|buen dia|buenas tardes|buenas noches)(?: que tal)?|que tal|como estas|gracias(?: muchas)?|muchas gracias)$/
        .test(mensajeSocial);
      if (esMensajeSocialBreve) {
        const respuestaSocial = /gracias/.test(mensajeSocial)
          ? '¡Con gusto! ¿En qué puedo ayudarte con North Services?'
          : '¡Hola! ¿En qué puedo ayudarte con North Services?';
        res.locals.auditoriaResultado = 'saludo';
        enviarEvento({ tipo: 'texto', texto: respuestaSocial });
        enviarEvento({ tipo: 'fin' });
        log.debug('Saludo o cortesía resuelto sin RAG ni Gemini.');
        return res.end();
      }

      // Inventarios por rol: desde aquí el chat usa una versión del servicio
      // que solo devuelve los inventarios que el rol puede ver (el
      // Administrador los ve todos). Sombrea al módulo completo.
      const [verInventarioMwd, verInventarioMotores] = await Promise.all([
        ragCategorias.puedeAccederModulo(req.user.rol, 'inventario_mwd'),
        ragCategorias.puedeAccederModulo(req.user.rol, 'inventario_motores'),
      ]);
      const inventorySync = inventorySyncBase.crearAccesoInventario({ mwd: verInventarioMwd, motores: verInventarioMotores });
      if (!verInventarioMwd || !verInventarioMotores) {
        const textoInventario = normalizar(preguntaLimpia);
        const pideDocumentacion = inventorySyncBase.esPreguntaDeDocumentacion(preguntaLimpia);
        const pideMwd = !verInventarioMwd && !pideDocumentacion
          && /\b(?:inventario\s+(?:de\s+)?(?:mwd|lwd|herramientas?)|(?:mwd|lwd)\s+inventario)\b/.test(textoInventario);
        const pideMotores = !verInventarioMotores && !pideDocumentacion
          && /\binventario\s+(?:de\s+)?motor(?:es)?\b/.test(textoInventario);
        if (pideMwd || pideMotores) {
          const nombre = pideMwd && pideMotores ? 'los inventarios MWD y de Motores'
            : pideMwd ? 'el inventario MWD' : 'el inventario de Motores';
          log.info(`[CHAT] Acceso a ${nombre} denegado para el rol "${req.user.rol || 'sin rol'}"`);
          res.locals.auditoriaResultado = 'fuera_de_alcance';
          enviarEvento({
            tipo: 'texto',
            texto: `No tengo acceso a ${nombre} para tu rol. Si necesitas consultarlo, pide al Administrador que lo active en los permisos de tu rol.`,
          });
          enviarEvento({ tipo: 'fin' });
          return res.end();
        }
      }

      if (inventorySync.esConsultaAmbiguaConteoKits(preguntaLimpia, contextoUsuario)) {
        const [kitsStarlink, ubicacionesMWD] = await Promise.all([
          getDB().collection('starlink_bot').countDocuments({}),
          getDatabase('inventarios')
            .collection('inventario_mwd')
            .distinct('metadata_original.ubicacion', { tipo: 'mwd' }),
        ]);

        const kitsNumeradosMWD = ubicacionesMWD
          .filter((ubicacion) => /^kit\s*\d+$/i.test(String(ubicacion || '')))
          .sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
        const extrasSinKitNumerado = ubicacionesMWD
          .filter((ubicacion) => ubicacion && !/^kit\s*\d+$/i.test(String(ubicacion)))
          .sort();
        const detalleMWD = kitsNumeradosMWD.length
          ? `En MWD hay ${kitsNumeradosMWD.length} kits de herramientas: ${kitsNumeradosMWD.join(', ')}.`
          : 'No hay kits MWD numerados registrados.';
        const detalleExtras = extrasSinKitNumerado.length
          ? `Además, hay herramientas en otras ubicaciones: ${extrasSinKitNumerado.join(', ')}.`
          : '';
        const respuestaKits = `North Services registra ${kitsStarlink} kits Starlink y ${kitsNumeradosMWD.length} kits MWD de herramientas. Son categorías distintas. ${detalleMWD} ${detalleExtras} ¿Te refieres a los kits Starlink o a los kits de herramientas MWD?`;

        enviarEvento({ tipo: 'texto', texto: respuestaKits });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: [
            { documento: 'Registro de equipos Starlink', seccion: 'Total registrado', relevancia: 1, descargas: [] },
            ...kitsNumeradosMWD.map((kit) => ({
              documento: 'Inventario MWD',
              seccion: kit,
              relevancia: 1,
              descargas: [],
            })),
          ],
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Conteo explícito de kits: ${kitsStarlink} Starlink, ${kitsNumeradosMWD.length} MWD.`);
        return res.end();
      }

      const preguntaHerramientas = normalizar(preguntaLimpia);
      const solicitaConteoHerramientas = /\b(?:cuant\w*|cantidad|numero|total)\b/.test(preguntaHerramientas);
      const consultaConteoHerramientas = /\bherramientas?\b/.test(preguntaHerramientas)
        && solicitaConteoHerramientas;
      // "¿Cuántas herramientas hay en (el kit) Telemetrix?": el lugar no es un
      // kit numerado, así que antes se respondía el total general (67). Si la
      // pregunta nombra una ubicación real, se cuenta solo esa, por tipo.
      const lugaresConteoHerramientas = consultaConteoHerramientas && !/\bkits?\s*0*\d+\b/.test(preguntaHerramientas)
        ? await inventorySync.buscarPorUbicacion(preguntaLimpia).catch(() => null)
        : null;
      if (lugaresConteoHerramientas?.length) {
        // "...y puedes nombrarlas?", "cuáles son", "lístalas": además del
        // conteo por tipo se muestran los identificadores de cada herramienta.
        const pideNombresHerramientas = /\b(?:nombr\w*|cuales|lista\w*|enumer\w*|menciona\w*|detall\w*|muestra\w*|identificador\w*|codigos?|series?)\b/
          .test(preguntaHerramientas);
        const bloques = lugaresConteoHerramientas.map(({ inventario, ubicacion, registros }) => {
          const porTipo = new Map();
          const estadoComun = valorComun(registros, (registro) => (inventario === 'mwd'
            ? registro.metadata_original?.status || registro.metadata_original?.estado
            : registro.metadata_original?.estado));
          for (const registro of registros) {
            const m = registro.metadata_original || {};
            const esMwd = inventario === 'mwd';
            const tipo = esMwd
              ? (/^battery$/i.test(m.tool_type || m.nombre || '') ? 'Batería' : (m.tool_type || m.nombre || 'Sin tipo'))
              : String(m.nombre || 'Sin tipo').toLowerCase().replace(/(^|[\s-])\p{L}/gu, (letra) => letra.toUpperCase());
            const identificador = esMwd
              ? inventorySync.identificadorVisible(registro, 'mwd')
              : (m.serial_number || m.descripcion || m.nombre || 'Sin serie');
            const porcentaje = esMwd ? inventorySync.obtenerPorcentajeInventario(m) : null;
            const estadoDetalle = [
              esMwd ? null : m.descripcion,
              estadoComun ? null : (esMwd ? (m.status || m.estado) : m.estado),
              porcentaje !== null ? `${porcentaje}%` : null,
            ].filter(Boolean).join(' · ');
            if (!porTipo.has(tipo)) porTipo.set(tipo, []);
            porTipo.get(tipo).push(`  - **${identificador}**${estadoDetalle ? ` — ${estadoDetalle}` : ''}`);
          }
          const detalle = [...porTipo.entries()]
            .sort(([a], [b]) => a.localeCompare(b, 'es'))
            .map(([tipo, items]) => (pideNombresHerramientas
              ? `- **${tipo}** (${items.length})\n${items.join('\n')}`
              : `- **${tipo}:** ${items.length}`))
            .join('\n');
          const origen = inventario === 'mwd' ? 'inventario MWD' : 'inventario de Motores';
          return `En **${ubicacion}** hay **${registros.length}** herramientas del ${origen}${estadoComun ? ` (todas en estado ${estadoComun})` : ''}:\n\n${detalle}`;
        });
        enviarEvento({ tipo: 'texto', texto: bloques.join('\n\n') });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: lugaresConteoHerramientas.map(({ inventario, ubicacion, registros }) => ({
            documento: inventario === 'mwd' ? 'Inventario MWD' : 'Inventario de Motores',
            seccion: `${ubicacion} (${registros.length})`,
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Conteo de herramientas por ubicación: ${lugaresConteoHerramientas.map(({ ubicacion, registros }) => `${ubicacion}=${registros.length}`).join(', ')}.`);
        return res.end();
      }
      if (consultaConteoHerramientas) {
        const kitsSolicitados = [...preguntaHerramientas.matchAll(/\bkits?\s*0*(\d+)\b|\by\s*0*(\d+)\b/g)]
          .map((match) => String(Number(match[1] || match[2])))
          .filter((kit, indice, kits) => kits.indexOf(kit) === indice);
        const registrosHerramientas = await inventorySync.buscarHerramientas(kitsSolicitados);
        const conteosPorKit = kitsSolicitados.map((kit) => {
          const codigoKit = kit.padStart(2, '0');
          const cantidad = registrosHerramientas.filter((registro) => (
            new RegExp(`^kit\\s*0*${kit}$`, 'i').test(registro.metadata_original?.ubicacion || '')
          )).length;
          return { codigoKit, cantidad };
        });
        const detalleKits = conteosPorKit
          .map(({ codigoKit, cantidad }) => `Kit ${codigoKit}: ${cantidad} herramientas`)
          .join('; ');
        const totalKitSolicitados = conteosPorKit.reduce((total, kit) => total + kit.cantidad, 0);
        const textoRespuesta = kitsSolicitados.length
          ? `${detalleKits}.${kitsSolicitados.length > 1 ? ` En conjunto, son ${totalKitSolicitados} herramientas.` : ''}`
          : `Hay ${registrosHerramientas.length} herramientas registradas en total en el inventario MWD.`;
        enviarEvento({ tipo: 'texto', texto: textoRespuesta });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: registrosHerramientas.map((registro) => ({
            documento: 'Inventario MWD',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Conteo de herramientas: ${kitsSolicitados.length ? detalleKits : registrosHerramientas.length}.`);
        return res.end();
      }

      const preguntaInspeccionMotores = normalizar(preguntaLimpia);
      const solicitaInspeccionMotores = /\binspeccion\b/.test(preguntaInspeccionMotores)
        && /\b(?:motor|motores|inventario|equipo|equipos)\b/.test(preguntaInspeccionMotores);
      const solicitaUltimaInspeccionMotor = solicitaInspeccionMotores
        && /\b(?:fecha|cuando|dia)\b/.test(preguntaInspeccionMotores)
        && /\b(?:ultim\w*|mas reciente|reciente|latest)\b/.test(preguntaInspeccionMotores);
      if (solicitaUltimaInspeccionMotor) {
        const ultimasInspecciones = await inventorySync.buscarUltimaInspeccionMotores();
        const detallesUltimaInspeccion = ultimasInspecciones.map(({ documento, fechaTexto }) => {
            const metadata = documento.metadata_original || {};
            const nombre = metadata.descripcion || metadata.nombre || 'Equipo';
            const detalles = [
              metadata.serial_number ? `serie ${metadata.serial_number}` : '',
              metadata.ubicacion ? `ubicación ${metadata.ubicacion}` : '',
              metadata.estado ? `estado ${metadata.estado}` : '',
              metadata.pin_box_cnx ? `conexión ${metadata.pin_box_cnx}` : '',
            ].filter(Boolean);
            return `${nombre}${detalles.length ? ` (${detalles.join('; ')})` : ''}, inspección ${fechaTexto}`;
          });
        const textoUltimaInspeccion = detallesUltimaInspeccion.length
          ? `La inspección más reciente registrada fue el ${ultimasInspecciones[0].fechaTexto}. ${detallesUltimaInspeccion.length > 1 ? `La comparten ${detallesUltimaInspeccion.length} equipos: ` : ''}${detallesUltimaInspeccion.join('; ')}.${ultimasInspecciones.some(({ documento }) => !documento.metadata_original?.serial_number) ? ' La serie no está disponible en los datos sincronizados.' : ''}`
          : 'No hay una fecha exacta de inspección registrada en las observaciones del inventario de Motores.';
        enviarEvento({ tipo: 'texto', texto: textoUltimaInspeccion });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: ultimasInspecciones.map(({ documento }) => ({
            documento: 'Inventario de Motores',
            seccion: [
              documento.metadata_original?.descripcion || documento.metadata_original?.nombre,
              documento.metadata_original?.serial_number,
            ].filter(Boolean).join(' — ') || 'Registro de inspección',
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Última fecha de inspección registrada: ${ultimasInspecciones[0]?.fechaTexto || 'sin fecha disponible'}.`);
        return res.end();
      }

      if (solicitaInspeccionMotores) {
        const estadoInspeccion = /\bsin\s+inspeccion\b/.test(preguntaInspeccionMotores)
          ? 'sin'
          : /\bcon\s+inspeccion\b/.test(preguntaInspeccionMotores)
            ? 'con'
            : null;
        const registrosInspeccion = await inventorySync.buscarMotoresPorInspeccion(estadoInspeccion);
        const pideConteoInspeccion = /\b(?:cuant\w*|cantidad|numero|total)\b/.test(preguntaInspeccionMotores);
        const detallesInspeccion = registrosInspeccion.map((registro) => {
          const metadata = registro.metadata_original || {};
          const descripcion = [metadata.nombre, metadata.descripcion]
            .filter(Boolean)
            .join(' — ') || 'Equipo';
          const serie = metadata.serial_number ? ` · Serie ${metadata.serial_number}` : '';
          const inspeccion = estadoInspeccion ? '' : metadata.inspeccion || metadata.observaciones || '';
          return `- ${descripcion}${serie}${inspeccion ? ` (${inspeccion})` : ''}`;
        });
        const textoInspeccion = registrosInspeccion.length
          ? pideConteoInspeccion
            ? `Hay ${registrosInspeccion.length} equipos con datos de inspección${estadoInspeccion ? ` (${estadoInspeccion} inspección)` : ''} en el inventario de Motores.`
            : `Equipos con datos de inspección${estadoInspeccion ? ` (${estadoInspeccion} inspección)` : ''}:\n${detallesInspeccion.join('\n')}`
          : 'No hay equipos que coincidan con ese estado de inspección en el inventario de Motores.';
        enviarEvento({ tipo: 'texto', texto: textoInspeccion });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: registrosInspeccion.map((registro) => ({
            documento: 'Inventario de Motores',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Consulta de inspección de Motores: ${registrosInspeccion.length} registros.`);
        return res.end();
      }

      const solicitaFechaRegistroMotor = /\bfecha\b/.test(preguntaInspeccionMotores)
        && /\b(?:motor|motores|equipo|equipos|serie|serial|registro|registrado|registrada)\b/.test(preguntaInspeccionMotores);
      if (solicitaFechaRegistroMotor) {
        const registrosFecha = await inventorySync.buscarMotoresPorFechaRegistro(preguntaLimpia);
        let textoFecha;
        if (registrosFecha === null) {
          textoFecha = 'Indícame el número de serie o la descripción del motor para buscar su fecha de registro.';
        } else if (registrosFecha.length) {
          textoFecha = registrosFecha.map((registro) => {
            const metadata = registro.metadata_original || {};
            const descripcion = metadata.descripcion || metadata.nombre || 'Equipo';
            const identificador = metadata.serial_number ? `, serie ${metadata.serial_number}` : '';
            return `${descripcion}${identificador}: fecha de registro ${metadata.fecha_registro}.`;
          }).join('\n');
        } else {
          textoFecha = 'No encontré un motor coincidente con ese identificador que tenga una fecha de registro disponible.';
        }
        enviarEvento({ tipo: 'texto', texto: textoFecha });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: (registrosFecha || []).map((registro) => ({
            documento: 'Inventario de Motores',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Consulta de fecha de registro de Motores: ${registrosFecha?.length ?? 0} coincidencias.`);
        return res.end();
      }

      // ========================================================
      // 0A. FICHA DE UNA HERRAMIENTA (MWD O MOTORES) POR SU CÓDIGO
      // ========================================================
      // Siempre los mismos campos y en el mismo orden, sin pasar por el
      // modelo: así no aparecen campos ajenos (como "Día de pago" o "Monto")
      // ni datos inventados.
      const fichasHerramienta = await inventorySync.buscarFichasPorIdentificador(preguntaLimpia)
        .catch((error) => {
          log.warn('[FICHA] No se pudo buscar la herramienta por código:', error.message);
          return [];
        });
      if (fichasHerramienta.length) {
        const conValor = (valor) => valor !== undefined && valor !== null && String(valor).trim() !== '';
        const fechaCorta = (valor) => {
          const coincidencia = String(valor || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
          return coincidencia ? `${coincidencia[3]}/${coincidencia[2]}/${coincidencia[1]}` : String(valor || '');
        };
        const titulo = (valor) => String(valor || '').toLowerCase().replace(/(^|\s)\p{L}/gu, (letra) => letra.toUpperCase());
        const siNo = (valor) => (/^(yes|si|sí|true|1)$/i.test(String(valor).trim()) ? 'Sí' : /^(no|false|0)$/i.test(String(valor).trim()) ? 'No' : valor);
        const nombreSeccionMotor = { '12,25': '12 1/4"', '8,5': '8 1/2"' };

        const armarFicha = ({ inventario, registro }) => {
          const m = registro.metadata_original || {};
          if (inventario === 'mwd') {
            const tipo = m.tool_type || m.nombre || 'Herramienta';
            const tipoVisible = /^battery$/i.test(tipo) ? 'Batería' : tipo;
            const identificador = inventorySync.identificadorVisible(registro, 'mwd');
            const porcentaje = inventorySync.obtenerPorcentajeInventario(m);
            const campos = [
              ['Tipo', tipoVisible],
              ['Estado', m.status || m.estado],
              ['Ubicación', m.location || m.ubicacion],
              [/^battery$/i.test(tipo) ? 'Carga' : 'Porcentaje', porcentaje !== null ? `${porcentaje}%` : null],
              ['Horas de operación', m.run_hours],
              ['Horas circuladas', m.circulated_hours],
              ['Requiere mantenimiento', conValor(m.requires_maintenance) ? siNo(m.requires_maintenance) : null],
              ['Último mantenimiento', conValor(m.last_maintenance_date || m.ultimo_mantenimiento) ? fechaCorta(m.last_maintenance_date || m.ultimo_mantenimiento) : null],
              ['Observaciones', m.notes || m.observaciones],
            ];
            return {
              encabezado: `**${tipoVisible} ${identificador}**`,
              origen: 'Inventario MWD',
              seccion: identificador,
              campos,
            };
          }
          const nombre = titulo(m.nombre || 'Equipo');
          const serie = m.serial_number;
          const campos = [
            ['Descripción', m.descripcion],
            ['Serie', serie],
            ['Sección', conValor(m.seccion) ? (nombreSeccionMotor[m.seccion] || m.seccion) : null],
            ['Conexión', m.pin_box_cnx],
            ['Estado', m.estado],
            ['Inspección', m.inspeccion],
            ['Ubicación', m.ubicacion],
            ['Observaciones', m.observaciones],
            ['Fecha de registro', conValor(m.fecha_registro) ? fechaCorta(m.fecha_registro) : null],
          ];
          return {
            encabezado: `**${nombre}${serie ? ` ${serie}` : ''}**`,
            origen: 'Inventario de Motores',
            seccion: inventorySync.identificadorVisible(registro, 'motores'),
            campos,
          };
        };

        const fichas = fichasHerramienta.map(armarFicha);
        const listaCampos = (campos, sangria = '') => campos
          .filter(([, valor]) => conValor(valor))
          .map(([etiqueta, valor]) => `${sangria}- **${etiqueta}:** ${valor}`)
          .join('\n');
        const textoFicha = fichas.length === 1
          ? `Esta es la información de ${fichas[0].encabezado} del ${fichas[0].origen.replace('Inventario', 'inventario')}:\n\n${listaCampos(fichas[0].campos)}`
          : `Encontré **${fichas.length}** equipos con ese identificador:\n\n${fichas
            .map((ficha) => `- ${ficha.encabezado} (${ficha.origen})\n${listaCampos(ficha.campos, '  ')}`)
            .join('\n')}`;

        enviarEvento({ tipo: 'texto', texto: textoFicha });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: fichas.map((ficha) => ({
            documento: ficha.origen,
            seccion: ficha.seccion,
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Ficha de herramienta resuelta: ${fichas.map((ficha) => ficha.encabezado).join(', ')}.`);
        return res.end();
      }

      const clasificacionInventario = await inventorySync.clasificarConsultaEquipoMWD(
        preguntaLimpia,
        contextoUsuario
      );
      const clasificacionesMultiples = await inventorySync.clasificarConsultasEquipoMWD(preguntaLimpia);
      const solicitaConsultaExactaMultiple = /\b(?:cuant\w*|cantidad|numero|total|cuales|lista\w*|enumer\w*|nombra\w*|how\s+many|list|name)\b/.test(preguntaLimpia.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
      if (clasificacionesMultiples.length > 1 && solicitaConsultaExactaMultiple) {
        const resultadosPorEquipo = await Promise.all(clasificacionesMultiples.map(async (clasificacion) => ({
          clasificacion,
          registros: await inventorySync.buscarInventario(preguntaLimpia, clasificacion),
        })));
        const solicitaConteoMultiple = /\b(?:cuant\w*|cantidad|numero|total|how\s+many)\b/.test(preguntaLimpia.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
        const lineaPorEquipo = resultadosPorEquipo.map(({ clasificacion, registros }) => {
          const nombreEquipo = clasificacion.equipo.nombre;
          const nombreNormalizado = nombreEquipo.toLowerCase();
          const etiqueta = /\bbattery\b/.test(nombreNormalizado)
            ? 'baterías'
            : /\blaptop\b/.test(nombreNormalizado)
              ? 'laptops'
              : /\btransmiter\b/.test(nombreNormalizado)
                ? 'transmisores'
                : /\bpulser\b/.test(nombreNormalizado)
                  ? `equipos ${nombreEquipo}`
                  : nombreEquipo;
          if (solicitaConteoMultiple) return `**${etiqueta}:** ${registros.length}`;
          const identificadores = registros.map((registro) => {
            const metadata = registro.metadata_original || {};
            const codigo = inventorySync.identificadorVisible(registro, 'mwd');
            const ubicacion = metadata.ubicacion || metadata.location;
            return `  - ${codigo}${ubicacion ? ` (${ubicacion})` : ''}`;
          });
          return `- **${etiqueta}** (${registros.length})${identificadores.length ? `\n${identificadores.join('\n')}` : '\n  - No hay registros.'}`;
        });
        const respuestaMultiple = solicitaConteoMultiple
          ? `**Cantidades exactas por tipo de equipo:**\n${lineaPorEquipo.map((linea) => `- ${linea}`).join('\n')}`
          : `**Registros encontrados por tipo de equipo:**\n${lineaPorEquipo.join('\n')}`;
        const registrosMultiples = resultadosPorEquipo.flatMap(({ registros }) => registros);
        enviarEvento({ tipo: 'texto', texto: respuestaMultiple });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: registrosMultiples.map((registro) => ({
            documento: 'Inventario MWD',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Consulta exacta de múltiples tipos MWD resuelta: ${resultadosPorEquipo.map(({ clasificacion, registros }) => `${clasificacion.equipo.nombre}=${registros.length}`).join(', ')}.`);
        return res.end();
      }
      if (clasificacionInventario?.solicitaListado
        || clasificacionInventario?.solicitaDescripcion
        || clasificacionInventario?.solicitaNotas
        || clasificacionInventario?.solicitaEstadoOperativo
        || clasificacionInventario?.solicitaUbicacion) {
        const registros = await inventorySync.buscarInventario(preguntaLimpia, clasificacionInventario);
        const codigoKit = clasificacionInventario.kit?.padStart(2, '0');
        // Lugar consultado (kit o ubicación nombrada) para el texto de la respuesta.
        const lugarConsulta = codigoKit ? `el Kit ${codigoKit}` : clasificacionInventario.ubicacionFiltrada || null;
        if (clasificacionInventario.solicitaUbicacion) {
          const ubicaciones = new Map();
          for (const registro of registros) {
            const metadata = registro.metadata_original || {};
            const ubicacion = metadata.ubicacion || metadata.location || 'Sin ubicación registrada';
            const identificador = metadata.tool_id;
            const codigoNoDisponible = !identificador || /^na|n\/a|sin-tool-id$/i.test(identificador);
            const nombreEquipo = clasificacionInventario.equipo.nombre.toLowerCase();
            const nombreVisible = /\bbattery\b/.test(nombreEquipo)
              ? 'Batería'
              : clasificacionInventario.equipo.etiqueta;
            const listado = ubicaciones.get(ubicacion) || [];
            const porcentaje = clasificacionInventario.filtroPorcentaje
              ? inventorySync.obtenerPorcentajeInventario(metadata)
              : '';
            listado.push(`${codigoNoDisponible ? `${nombreVisible} sin identificador visible` : `${nombreVisible} ${identificador}`}${porcentaje !== '' && porcentaje !== null ? ` (${porcentaje}%)` : ''}`);
            ubicaciones.set(ubicacion, listado);
          }
          const detalleUbicaciones = [...ubicaciones.entries()]
            .sort(([ubicacionA], [ubicacionB]) => ubicacionA.localeCompare(ubicacionB, undefined, { numeric: true }))
            .map(([ubicacion, equipos]) => (
              `- **${ubicacion}**: ${equipos.length}\n${equipos.map((equipo) => `  - ${equipo}`).join('\n')}`
            ))
            .join('\n');
          const nombreEquipo = clasificacionInventario.equipo.nombre.toLowerCase();
          const nombrePlural = /\bbattery\b/.test(nombreEquipo)
            ? 'baterías'
            : /\blaptop\b/.test(nombreEquipo)
              ? 'laptops'
              : /\belectronic\b/.test(nombreEquipo)
                ? 'equipos electrónicos'
                : `equipos ${clasificacionInventario.equipo.nombre}`;
          const calificadorOperativo = clasificacionInventario.solicitaEstadoOperativo
            ? (/\bbattery\b/.test(nombreEquipo) ? ' operativas' : ' operativos')
            : '';
          const filtroPorcentaje = clasificacionInventario.filtroPorcentaje;
          const calificadorPorcentaje = filtroPorcentaje
            ? ` con porcentaje ${({
                gt: 'mayor de',
                gte: 'de al menos',
                lt: 'menor de',
                lte: 'de como máximo',
            })[filtroPorcentaje.operador]} ${filtroPorcentaje.valor}%`
            : '';
          const textoUbicaciones = registros.length
            ? `Hay **${registros.length}** ${nombrePlural}${calificadorOperativo}${calificadorPorcentaje}${lugarConsulta ? ` en ${lugarConsulta}` : ''}.\n\n**Ubicaciones y equipos:**\n${detalleUbicaciones}`
            : `No encontré registros de ${nombrePlural} con ubicación en el inventario.`;
          enviarEvento({ tipo: 'texto', texto: textoUbicaciones });
          enviarEvento({
            tipo: 'fuentes',
            fuentes: registros.map((registro) => ({
              documento: 'Inventario MWD',
              seccion: inventorySync.identificadorVisible(registro),
              relevancia: 1,
              descargas: [],
            })),
          });
          enviarEvento({ tipo: 'fin' });
          log.debug(`Consulta de ubicaciones MWD (${clasificacionInventario.equipo.nombre}): ${registros.length} registros.`);
          return res.end();
        }
        if (clasificacionInventario.solicitaDescripcion || clasificacionInventario.solicitaNotas) {
          const lineasDescripciones = registros.map((registro, indice) => {
            const metadata = registro.metadata_original || {};
            const codigo = inventorySync.identificadorVisible(registro, 'mwd');
            const descripcion = clasificacionInventario.solicitaNotas
              ? String(metadata.observaciones || '').trim()
              : String(metadata.observaciones || '').trim()
                || String(metadata.descripcion || '')
                .replace(/(?:^|;\s*)identificador externo\s+[^;]*/gi, '')
                .replace(/;\s*horas de operaci[oó]n\s+[^;]*/gi, '')
                .replace(/;\s*horas circuladas\s+[^;]*/gi, '')
                .replace(/;\s*requiere mantenimiento\s+[^;]*/gi, '')
                .replace(/^;\s*|\s*;\s*$/g, '')
                .trim();
            const etiquetaCampo = clasificacionInventario.solicitaNotas ? 'nota' : 'descripción';
            const detalleDescripcion = descripcion || `Sin ${etiquetaCampo} adicional registrada en el inventario.`;
            const ubicacion = metadata.ubicacion ? ` — ${metadata.ubicacion}` : '';
            return `${indice + 1}. **${codigo}**${ubicacion}: ${detalleDescripcion}`;
          });
          const textoRespuesta = registros.length
            ? `Datos registrados para **${registros.length}** equipos ${clasificacionInventario.equipo.etiqueta} en el inventario:\n\n${lineasDescripciones.join('\n')}`
            : `No se encontraron registros de ${clasificacionInventario.equipo.etiqueta} en el inventario.`;

          enviarEvento({ tipo: 'texto', texto: textoRespuesta });
          enviarEvento({
            tipo: 'fuentes',
            fuentes: registros.map((registro) => ({
              documento: 'Inventario MWD',
              seccion: inventorySync.identificadorVisible(registro),
              relevancia: 1,
              descargas: [],
            })),
          });
          enviarEvento({ tipo: 'fin' });
          log.debug(`Consulta exacta MWD resuelta con ${registros.length} registros.`);
          return res.end();
        }

        if (clasificacionInventario.solicitaEstadoOperativo) {
          const nombreEquipo = clasificacionInventario.equipo.nombre;
          const tipoNormalizado = nombreEquipo.toLowerCase();
          const nombrePlural = /\bbattery\b/.test(tipoNormalizado)
            ? 'baterías'
            : /\belectronic\b/.test(tipoNormalizado)
              ? 'equipos electrónicos'
              : `equipos ${nombreEquipo}`;
          const adjetivoOperativo = /\bbattery\b/.test(tipoNormalizado) ? 'operativas' : 'operativos';
          const participioRegistrado = /\bbattery\b/.test(tipoNormalizado) ? 'registradas' : 'registrados';
          const nombreSingular = /\bbattery\b/.test(tipoNormalizado)
            ? 'Batería'
            : /\belectronic\b/.test(tipoNormalizado)
              ? 'Equipo electrónico'
              : nombreEquipo;
          const alcance = lugarConsulta ? ` en ${lugarConsulta}` : '';
          const pideSoloConteo = clasificacionInventario.solicitaListado
            && !clasificacionInventario.solicitaDetalleOperativos;
          if (pideSoloConteo) {
            const textoRespuesta = registros.length
              ? `Hay **${registros.length}** ${nombrePlural} ${adjetivoOperativo}${alcance}.`
              : `No hay ${nombrePlural} ${adjetivoOperativo}${alcance} ${participioRegistrado} en el inventario.`;
            enviarEvento({ tipo: 'texto', texto: textoRespuesta });
            enviarEvento({
              tipo: 'fuentes',
              fuentes: registros.map((registro) => ({
                documento: 'Inventario MWD',
                seccion: inventorySync.identificadorVisible(registro),
                relevancia: 1,
                descargas: [],
              })),
            });
            enviarEvento({ tipo: 'fin' });
            log.debug(`Conteo de equipos operativos (${nombreEquipo}): ${registros.length} registros.`);
            return res.end();
          }

          const ubicacionComun = valorComun(registros, (registro) => registro.metadata_original?.ubicacion || registro.metadata_original?.location);
          const detalleOperativos = registros.map((registro) => {
            const metadata = registro.metadata_original || {};
            const identificador = inventorySync.identificadorVisible(registro, 'mwd');
            const ubicacion = ubicacionComun ? null : metadata.ubicacion || metadata.location;
            const horas = metadata.run_hours;
            const horasCirculadas = metadata.circulated_hours;
            const porcentaje = inventorySync.obtenerPorcentajeInventario(metadata);
            const detalles = [
              ubicacion ? `ubicación ${ubicacion}` : '',
              horas !== undefined ? `${horas} horas de operación` : '',
              horasCirculadas !== undefined ? `${horasCirculadas} horas circuladas` : '',
              clasificacionInventario.filtroPorcentaje && porcentaje !== null
                ? `${porcentaje}%`
                : '',
            ].filter(Boolean);
            return `- **${nombreSingular} ${identificador}**${detalles.length ? ` — ${detalles.join(' · ')}` : ''}`;
          });
          const textoRespuesta = registros.length
            ? `Hay **${registros.length}** ${nombrePlural} ${adjetivoOperativo}${alcance || (ubicacionComun ? `, todas en ${ubicacionComun}` : '')}:\n\n${detalleOperativos.join('\n')}`
            : `No hay ${nombrePlural} ${adjetivoOperativo}${alcance} ${participioRegistrado} en el inventario.`;
          enviarEvento({ tipo: 'texto', texto: textoRespuesta });
          enviarEvento({
            tipo: 'fuentes',
            fuentes: registros.map((registro) => ({
              documento: 'Inventario MWD',
              seccion: inventorySync.identificadorVisible(registro),
              relevancia: 1,
              descargas: [],
            })),
          });
          enviarEvento({ tipo: 'fin' });
          log.debug(`Consulta de equipos operativos (${nombreEquipo}) resuelta con ${registros.length} registros.`);
          return res.end();
        }

        const ubicacionComunListado = valorComun(registros, (registro) => registro.metadata_original?.ubicacion || registro.metadata_original?.location);
        const lineasCodigos = registros.map((registro) => {
          const metadata = registro.metadata_original || {};
          const codigo = inventorySync.identificadorVisible(registro, 'mwd');
          const ubicacion = ubicacionComunListado ? null : metadata.ubicacion || metadata.location;
          return `- **${codigo}**${ubicacion ? ` · ${ubicacion}` : ''}`;
        });
        const alcance = lugarConsulta
          ? `en ${lugarConsulta}`
          : ubicacionComunListado ? `(todos en ${ubicacionComunListado})` : 'en el inventario MWD completo';
        const textoRespuesta = registros.length
          ? `Hay **${registros.length}** registros de ${clasificacionInventario.equipo.etiqueta} ${alcance}.\n\n**Tool IDs:**\n${lineasCodigos.join('\n')}`
          : `No hay registros de ${clasificacionInventario.equipo.etiqueta} ${alcance}.`;

        enviarEvento({ tipo: 'texto', texto: textoRespuesta });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: registros.map((registro) => ({
            documento: 'Inventario MWD',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Consulta exacta de inventario MWD resuelta con ${registros.length} registros.`);
        return res.end();
      }

      // ========================================================
      // 0B. CONTEOS Y LISTADOS EXACTOS DEL INVENTARIO DE MOTORES
      // ========================================================
      // "¿Cuántos motores tenemos?" se responde con los registros
      // sincronizados, igual que las baterías en MWD: sin embeddings, sin
      // documentos ni Gemini, así que la cifra es exacta y llega al instante.
      const consultaMotores = await inventorySync.clasificarConsultaMotores(preguntaLimpia)
        .catch((error) => {
          console.warn(`[CHAT] No se pudo clasificar la consulta de Motores: ${error.message}`);
          return null;
        });
      if (consultaMotores) {
        const registrosMotores = await inventorySync.buscarEquiposMotores(consultaMotores);
        const PLURALES_MOTOR = {
          MOTOR: 'motores',
          STATOR: 'stators',
          ROTOR: 'rotores',
          STB: 'estabilizadores (STB)',
          JAR: 'jars (martillos)',
          REPUESTO: 'repuestos',
        };
        const etiquetaTipos = consultaMotores.inventarioCompleto
          ? 'registros'
          : consultaMotores.tipos
            .map((tipo) => PLURALES_MOTOR[tipo.toUpperCase()] || `registros de ${tipo}`)
            .join(' y ');
        const nombreSeccion = { '12,25': '12 1/4"', '8,5': '8 1/2"' };
        const filtros = [
          consultaMotores.estado ? consultaMotores.estado.toLowerCase().replace(/o$/, 'os') : '',
          consultaMotores.seccion ? `de ${nombreSeccion[consultaMotores.seccion]}` : '',
        ].filter(Boolean).join(' ');
        const contarPor = (campo, etiquetas = {}) => {
          const conteo = new Map();
          for (const registro of registrosMotores) {
            const valor = registro.metadata_original?.[campo] || 'sin dato';
            conteo.set(valor, (conteo.get(valor) || 0) + 1);
          }
          return [...conteo.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([valor, cantidad]) => `${etiquetas[valor] || valor}: ${cantidad}`)
            .join(' · ');
        };

        let textoMotores;
        if (!registrosMotores.length) {
          textoMotores = `No hay ${etiquetaTipos}${filtros ? ` ${filtros}` : ''} en el inventario de Motores.`;
        } else if (consultaMotores.inventarioCompleto) {
          const porTipo = contarPor('nombre').split(' · ').map((linea) => `- ${linea}`).join('\n');
          textoMotores = `El inventario de Motores tiene **${registrosMotores.length}** registros${filtros ? ` ${filtros}` : ''}.\n\n`
            + `**Por tipo de equipo:**\n${porTipo}`;
        } else {
          const resumen = [
            consultaMotores.estado ? '' : `**Por estado:** ${contarPor('estado')}`,
            consultaMotores.seccion ? '' : `**Por sección:** ${contarPor('seccion', nombreSeccion)}`,
          ].filter(Boolean).join('\n');
          const LIMITE_LISTADO = 40;
          const listados = registrosMotores.slice(0, LIMITE_LISTADO);
          // Lo que ya filtró la pregunta (estado) o que es igual en todos no
          // se repite en cada línea; con varias ubicaciones se agrupa por ellas.
          const estadoComun = consultaMotores.estado
            || valorComun(registrosMotores, (registro) => registro.metadata_original?.estado);
          const ubicaciones = new Map();
          for (const registro of listados) {
            const metadata = registro.metadata_original || {};
            const ubicacion = metadata.ubicacion || 'Sin ubicación registrada';
            const detalles = [
              metadata.serial_number ? `Serie ${metadata.serial_number}` : 'Sin serie',
              estadoComun ? '' : metadata.estado || '',
            ].filter(Boolean).join(' · ');
            if (!ubicaciones.has(ubicacion)) ubicaciones.set(ubicacion, []);
            ubicaciones.get(ubicacion).push(`**${metadata.descripcion || metadata.nombre || 'Equipo'}** — ${detalles}`);
          }
          const cuerpo = ubicaciones.size === 1
            ? `**Ubicación:** ${[...ubicaciones.keys()][0]}\n\n${[...ubicaciones.values()][0].map((linea) => `- ${linea}`).join('\n')}`
            : [...ubicaciones.entries()]
              .sort(([a], [b]) => a.localeCompare(b, 'es', { numeric: true }))
              .map(([ubicacion, items]) => `- **${ubicacion}** (${items.length})\n${items.map((linea) => `  - ${linea}`).join('\n')}`)
              .join('\n');
          const resto = registrosMotores.length - listados.length;
          textoMotores = `Hay **${registrosMotores.length}** ${etiquetaTipos}${filtros ? ` ${filtros}` : ''} en el inventario de Motores.`
            + `${resumen ? `\n${resumen}` : ''}\n\n${cuerpo}`
            + `${resto > 0 ? `\n\n… y ${resto} registros más.` : ''}`;
        }

        enviarEvento({ tipo: 'texto', texto: textoMotores });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: registrosMotores.slice(0, 40).map((registro) => ({
            documento: 'Inventario de Motores',
            seccion: inventorySync.identificadorVisible(registro),
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Consulta exacta de inventario de Motores resuelta con ${registrosMotores.length} registros.`);
        return res.end();
      }

      // ========================================================
      // 0C. CONTENIDO DE UN KIT O UBICACIÓN COMPLETA (MWD Y MOTORES)
      // ========================================================
      // "¿Qué hay en el Kit 03?", "equipos en Telemetrix", "qué tiene el Rack
      // #04": antes iban a embeddings + Gemini (varios segundos y a veces
      // incompleto). Ahora se listan todos los registros de esa ubicación,
      // agrupados por tipo. Solo se activa si la pregunta pide contenido o
      // información y nombra una ubicación real del inventario.
      const pideContenidoUbicacion = !inventorySync.esPreguntaDeDocumentacion(preguntaLimpia) && /\b(?:que|cuales|cuantos?|cuantas?|lista\w*|hay|tiene\w*|contiene\w*|herramientas?|equipos?|informacion|inventario|detalle\w*|muestra\w*|dame|brinda\w*|todo|todos|todas|completo)\b/
        .test(normalizar(preguntaLimpia));
      // Si además nombra un tipo de equipo MWD ("baterías del kit 3"), se
      // listan solo los de ese tipo en esa ubicación.
      const equipoEnUbicacion = clasificacionInventario?.equipo?.nombre || null;
      const ubicacionesConsultadas = (pideContenidoUbicacion || equipoEnUbicacion)
        ? await inventorySync.buscarPorUbicacion(preguntaLimpia)
          .then((lugares) => (equipoEnUbicacion && lugares
            ? lugares
              .filter(({ inventario }) => inventario === 'mwd')
              .map((lugar) => ({
                ...lugar,
                registros: lugar.registros.filter((registro) => registro.metadata_original?.nombre === equipoEnUbicacion),
              }))
            : lugares))
          .catch((error) => {
            log.warn('[UBICACION] No se pudo buscar la ubicación:', error.message);
            return null;
          })
        : null;
      if (ubicacionesConsultadas?.length) {
        const tituloTipo = (valor) => String(valor || 'Sin tipo').toLowerCase()
          .replace(/(^|[\s-])\p{L}/gu, (letra) => letra.toUpperCase());
        const bloques = ubicacionesConsultadas.map(({ inventario, ubicacion, registros }) => {
          if (!registros.length) {
            return `No hay ${equipoEnUbicacion ? `equipos ${equipoEnUbicacion}` : 'registros'} en **${ubicacion}** según el inventario.`;
          }
          const grupos = new Map();
          const estadoComun = valorComun(registros, (registro) => (inventario === 'mwd'
            ? registro.metadata_original?.status || registro.metadata_original?.estado
            : registro.metadata_original?.estado));
          for (const registro of registros) {
            const m = registro.metadata_original || {};
            const esMwd = inventario === 'mwd';
            const tipo = esMwd
              ? (/^battery$/i.test(m.tool_type || m.nombre || '') ? 'Batería' : (m.tool_type || m.nombre || 'Sin tipo'))
              : tituloTipo(m.nombre);
            const identificador = esMwd
              ? inventorySync.identificadorVisible(registro, 'mwd')
              : (m.serial_number || m.descripcion || m.nombre || 'Sin serie');
            const porcentaje = esMwd ? inventorySync.obtenerPorcentajeInventario(m) : null;
            const detalle = [
              esMwd ? null : m.descripcion,
              estadoComun ? null : (esMwd ? (m.status || m.estado) : m.estado),
              porcentaje !== null ? `${porcentaje}%` : null,
            ].filter(Boolean).join(' · ');
            if (!grupos.has(tipo)) grupos.set(tipo, []);
            grupos.get(tipo).push(`  - **${identificador}**${detalle ? ` — ${detalle}` : ''}`);
          }
          const lineas = [...grupos.entries()]
            .sort(([a], [b]) => a.localeCompare(b, 'es'))
            .map(([tipo, items]) => `- **${tipo}** (${items.length})\n${items.join('\n')}`)
            .join('\n');
          const origen = inventario === 'mwd' ? 'inventario MWD' : 'inventario de Motores';
          return `En **${ubicacion}** hay **${registros.length}** ${registros.length === 1 ? 'registro' : 'registros'} del ${origen}${estadoComun && registros.length > 1 ? ` (todos en estado ${estadoComun})` : ''}:\n\n${lineas}`;
        });
        enviarEvento({ tipo: 'texto', texto: bloques.join('\n\n') });
        enviarEvento({
          tipo: 'fuentes',
          fuentes: ubicacionesConsultadas.map(({ inventario, ubicacion, registros }) => ({
            documento: inventario === 'mwd' ? 'Inventario MWD' : 'Inventario de Motores',
            seccion: `${ubicacion} (${registros.length})`,
            relevancia: 1,
            descargas: [],
          })),
        });
        enviarEvento({ tipo: 'fin' });
        log.debug(`Contenido de ubicación resuelto: ${ubicacionesConsultadas.map(({ ubicacion, registros }) => `${ubicacion}=${registros.length}`).join(', ')}.`);
        return res.end();
      }

      // ========================================================
      // 1. EMBEDDING
      // ========================================================

      // Todo lo que no depende del embedding arranca a la vez que él: antes
      // permisos, interruptores de Drive/web y las tres búsquedas (RAG,
      // inventario y web) se esperaban una tras otra.
      const inicioEmbedding = Date.now();

      // La lista de fuentes se resuelve en el backend a partir de la categoría
      // de cada documento. El cliente NO puede pedir fuentes: cambiarla a mano
      // en la petición HTTP no sirve. El Administrador recibe todas las
      // categorías activas.
      const fuentesPromesa = ragCategorias.obtenerFuentesPermitidas(req.user.rol);
      // Si la pregunta es sobre reportes de operaciones, la respuesta sale de
      // Drive y los folletos solo desviarían la respuesta hacia el catálogo.
      const pareceReportes = esPreguntaReportesOperaciones(preguntaLimpia);
      const drivePromesa = pareceReportes ? driveEstaHabilitado() : Promise.resolve(false);
      // La web de la empresa describe la casa y sus servicios: se consulta para
      // todos los roles, salvo que el Administrador la apague.
      const webHabilitadaPromesa = webEmpresa.estaHabilitada();

      let vectorConsulta = null;
      let errorEmbedding = null;
      const embeddingPromesa = generarEmbedding(preguntaLimpia, { consulta: true })
        .then((vector) => { vectorConsulta = vector; })
        .catch((error) => {
          errorEmbedding = error;
          console.warn(`[CHAT] Gemini no pudo generar el embedding; se usará búsqueda textual y Ollama: ${error.message}`);
          enviarEvento({
            tipo: 'estado',
            mensaje: 'Gemini no está disponible; buscando coincidencias textuales y preparando respuesta local...',
          });
        });

      const esPreguntaDeReportes = pareceReportes && await drivePromesa;
      if (pareceReportes && !esPreguntaDeReportes) {
        log.debug('Google Drive está deshabilitado globalmente; la consulta de reportes sigue con el RAG.');
      }

      // El inventario calcula su propio vector (768 dimensiones), así que no
      // espera al de Gemini; si falla, cae a la búsqueda por texto.
      const inventarioPromesa = esPreguntaDeReportes
        ? Promise.resolve([])
        : (async () => {
          const inicioInv = Date.now();
          const filas = await inventorySync.buscarInventario(preguntaLimpia)
            .catch((error) => {
              console.warn(`[CHAT] Búsqueda semántica de inventario falló; se usa la textual: ${error.message}`);
              return inventorySync.buscarInventarioPorTexto(preguntaLimpia);
            })
            .catch((error) => {
              console.error(`[CHAT] No se pudo consultar el inventario RAG: ${error.message}`);
              return [];
            });
          log.debug(`Inventario RAG: ${filas.length} resultados (${Date.now() - inicioInv} ms)`);
          return filas;
        })();

      await embeddingPromesa;
      const tiempoEmbedding = Date.now() - inicioEmbedding;
      log.debug(`Embedding: ${tiempoEmbedding} ms`);
      enviarEvento({ tipo: 'estado', mensaje: 'Buscando información relevante...' });

      const inicioMongo = Date.now();
      const [fuentesAutorizadas, webEmpresaHabilitada] = await Promise.all([fuentesPromesa, webHabilitadaPromesa]);

      // Defensa en profundidad: además de filtrar en la consulta, se filtran
      // las filas devueltas. Así un documento mal indexado o un cambio de
      // permisos reciente no puede filtrarse por el RAG unificado.
      const idsFuentesAutorizadas = new Set(fuentesAutorizadas.map((fuente) => fuente.id));
      log.debug(`Rol "${req.user.rol || 'sin rol'}" → fuentes: ${
        fuentesAutorizadas.length ? fuentesAutorizadas.map((fuente) => fuente.coleccion).join(', ') : 'ninguna'
      }`);

      const ragPromesa = esPreguntaDeReportes
        ? Promise.resolve([])
        : (async () => {
          const inicioUnificado = Date.now();
          const filas = await rag.buscarUnificado({
            vectorConsulta,
            pregunta: preguntaLimpia,
            categoriaIds: fuentesAutorizadas.map((fuente) => fuente.id),
            limite: RAG_LIMIT,
            umbral: RAG_SCORE_THRESHOLD,
          }).catch((error) => {
            console.error(`[RAG] Búsqueda unificada falló: ${error.message}`);
            return [];
          });
          log.debug(`Búsqueda unificada: ${filas.length} resultados (${Date.now() - inicioUnificado} ms)`);
          return [filas];
        })();

      const webPromesa = esPreguntaDeReportes || !webEmpresaHabilitada || !vectorConsulta
        ? Promise.resolve([])
        : (async () => {
          const inicioWeb = Date.now();
          const filas = await webEmpresa.buscarEnWebEmpresa(vectorConsulta).catch((error) => {
            console.error(`[WEB] Búsqueda en la web de la empresa falló: ${error.message}`);
            return [];
          });
          log.debug(`Búsqueda en web de la empresa: ${filas.length} resultados (${Date.now() - inicioWeb} ms)`);
          return filas;
        })();
      if (!vectorConsulta && webEmpresaHabilitada) {
        console.warn('[CHAT] Se omite la búsqueda semántica en la web porque no hay embedding de consulta.');
      }

      const [resultadosPorFuente, resultadosInventario, resultadosWeb] = await Promise.all([
        ragPromesa,
        inventarioPromesa,
        webPromesa,
      ]);

      const filasInventario = resultadosInventario.map((fila) => {
        const identificador = inventorySync.identificadorVisible(fila);
        return {
          nombreManual: fila.tipo === 'mwd' ? 'Registro de inventario MWD' : 'Registro de inventario Motores',
          titulo_seccion: identificador,
          contenido_texto: fila.texto_plano,
          score: Number(fila.score || 0),
          esInventario: true,
          inventarioTipo: fila.tipo,
          identificadorVisible: identificador,
          metadataOriginal: fila.metadata_original || {},
        };
      });
      log.debug(`Fragmentos de la web de la empresa recuperados: ${resultadosWeb.length}`);

      const filasContexto = [
        ...resultadosPorFuente
          .flat()
          .filter((fila) => idsFuentesAutorizadas.has(fila.categoriaId)),
        ...filasInventario,
        ...resultadosWeb
      ];

      // ========================================================
      // ORDEN GLOBAL POR PUNTUACIÓN
      // ========================================================

      filasContexto.sort(
        (a, b) => (b.score || 0) - (a.score || 0)
      );

      const tiempoMongo =
        Date.now() -
        inicioMongo;

      log.debug(
        `MongoDB: ${tiempoMongo} ms`
      );

      log.debug(
        `Resultados encontrados: ${filasContexto.length}`
      );

      log.debug(
        'Scores:',
        filasContexto.map(
          (fila) =>
            Number(
              fila.score || 0
            ).toFixed(4)
        )
      );

      // Resumen compacto del RAG: sirve para ver de un vistazo por dónde
      // salió cada recuperación (índice vectorial de Atlas o los respaldos).
      const enMemoria = filasContexto.filter((fila) => fila.busquedaEnMemoria).length;
      const lexica = filasContexto.filter((fila) => fila.busquedaLexica).length;
      const deWeb = filasContexto.filter((fila) => fila.origenWeb).length;
      const deInventario = filasContexto.filter((fila) => fila.esInventario).length;
      const vectorial = filasContexto.length - enMemoria - lexica - deWeb - deInventario;

      // ========================================================
      // 3. FILTRO
      // ========================================================

      let resultadosRelevantes =
        filasContexto.filter(
          (fila) =>
            typeof fila.score ===
              'number' &&
            fila.score >= (
              fila.origenWeb
                ? webEmpresa.UMBRAL_RELEVANCIA
                : fila.esInventario
                  ? Number(process.env.INVENTARIO_RAG_SCORE_THRESHOLD || '0.45')
                : RAG_SCORE_THRESHOLD
            )
        );

      log.debug(
        `Resumen: consultaDims=${vectorConsulta?.length ?? 0} | ` +
        `vectorial=${vectorial} enMemoria=${enMemoria} lexica=${lexica} web=${deWeb} inventario=${deInventario} | ` +
        `relevantes=${resultadosRelevantes.length}`
      );

      // --------------------------------------------------------
      // ORDEN POR FECHA REAL DE ARCHIVO (para torque logs)
      // El score de similitud NO implica orden temporal: dos
      // torque logs distintos tienen scores casi idénticos. Si el
      // usuario pide "el primer torque log", se ordena por la fecha
      // del nombre de archivo (AAAAMMDD_HHMMSS) y no por score.
      // --------------------------------------------------------

      const fechaDesdeNombre = nombre => {
        const m = String(
          nombre || ''
        ).match(/(\d{4})(\d{2})(\d{2})[_-]?(\d{2})?(\d{2})?(\d{2})?/);

        if (m) {
          return `${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}`;
        }

        const m2 = String(
          nombre || ''
        ).match(/(\d{4})[-_](\d{2})[-_](\d{2})/);

        if (m2) {
          return `${m2[1]}-${m2[2]}-${m2[3]}T00:00:00`;
        }

        return null;
      };

      const esTorqueLog = nombre => /torque[\s_-]?log/i.test(
        String(nombre || '')
      );

      const pidePrimerLog =
        /primer|primero|primer torque|mas antiguo|más antiguo|inicial/i.test(
          preguntaLimpia
        ) &&
        /torque/i.test(
          preguntaLimpia
        );

      if (pidePrimerLog) {
        // "El primer torque log" se resuelve por la fecha del nombre. Antes se
        // consultaba una colección 'archivos' en MongoDB que no existe (los
        // archivos viven en Firestore): siempre volvía vacía y caía aquí.
        const conFecha = resultadosRelevantes
          .map(fila => ({
            fila,
            fecha: fechaDesdeNombre(fila.nombreManual)
          }))
          .filter(x => x.fecha);

        if (conFecha.length > 0) {
          conFecha.sort(
            (a, b) => a.fecha.localeCompare(b.fecha)
          );

          const primero = conFecha[0].fila;
          const nombrePrimero = primero.nombreManual;

          const tienePrimeraFecha = esTorqueLog(nombrePrimero);

          if (tienePrimeraFecha) {
            log.debug(
              `"Primer torque log" resuelto por fecha: ${nombrePrimero} (${conFecha[0].fecha})`
            );

            resultadosRelevantes.sort((a, b) => {
              if (a.nombreManual === nombrePrimero) return -1;
              if (b.nombreManual === nombrePrimero) return 1;
              const fa = fechaDesdeNombre(a.nombreManual);
              const fb = fechaDesdeNombre(b.nombreManual);

              if (fa && fb) return fa.localeCompare(fb);
              if (fa) return -1;
              if (fb) return 1;

              return (
                (b.score || 0) - (a.score || 0)
              );
            });
          }
        }
      } else {
        // Sin pedido explícito de "el primero": aun así, ordena por
        // fecha cuando el nombre la tiene, para que el orden del
        // contexto sea cronológico y no aleatorio por score.
        resultadosRelevantes.sort((a, b) => {
          const fa = fechaDesdeNombre(a.nombreManual);
          const fb = fechaDesdeNombre(b.nombreManual);

          if (fa && fb) return fa.localeCompare(fb);
          if (fa) return -1;
          if (fb) return 1;

          return (
            (b.score || 0) - (a.score || 0)
          );
        });
      }

      // Se limita cuántos fragmentos van al modelo: los de mayor score son los
      // más útiles y así el prompt no supera la ventana de contexto (ni diluye
      // la respuesta con contenido poco relevante).
      const RAG_MAX_CONTEXTO = Number(process.env.RAG_MAX_CONTEXTO || '12');
      if (resultadosRelevantes.length > RAG_MAX_CONTEXTO) {
        log.debug(
          `Resultados relevantes: ${resultadosRelevantes.length}; se envían los ${RAG_MAX_CONTEXTO} de mayor score al modelo.`
        );
        resultadosRelevantes = resultadosRelevantes.slice(0, RAG_MAX_CONTEXTO);
      }

      log.debug(
        `Resultados relevantes: ${resultadosRelevantes.length}`
      );

      // ========================================================
      // 4. CONSULTA STARLINK BOT
      // ========================================================

      const inicioStarlink = Date.now();
      let contextoStarlink = '';
      let registrosStarlinkConsultados = 0;

      // Detectar consultas explícitas de Starlink. Las palabras genéricas
      // como "pozo", "lote" o "fluidos" no bastan: pueden desviar consultas
      // de operaciones y servicios a la colección de facturación.
      const palabrasClaveStarlink = [
        'starlink', 'internet satelital', 'conexion satelital',
        'kit starlink', 'antena starlink', 'equipo starlink',
        'codigo kit', 'serie antena', 'fecha ultimo pago', 'inicio periodo',
      ];
      const consultaConContexto = [...contextoUsuario.slice(-2), preguntaLimpia].join(' ');
      const normalizarConsultaStarlink = (texto) => texto
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
      const contieneReferenciaStarlink = (texto) => {
        const normalizado = normalizarConsultaStarlink(texto);
        return palabrasClaveStarlink.some((palabra) => normalizado.includes(palabra));
      };
      const preguntaMinuscula = normalizarConsultaStarlink(consultaConContexto);
      const esPreguntaStarlink = !clasificacionInventario
        && (contieneReferenciaStarlink(preguntaLimpia)
          || /\bkits?\b/.test(normalizarConsultaStarlink(preguntaLimpia))
          || (/^(?:y|tambien|ademas|en ese caso)\b/i.test(normalizarConsultaStarlink(preguntaLimpia))
            && contextoUsuario.slice(-2).some(contieneReferenciaStarlink)));

      log.debug(`Pregunta: "${preguntaLimpia}"`);
      log.debug(`¿Es pregunta Starlink?: ${esPreguntaStarlink}`);

      if (esPreguntaStarlink) {
        // Starlink no es una categoría de conocimiento: es un módulo
        // independiente. Su acceso se decide con la configuración por
        // rol que guarda el Administrador, sin condiciones escritas en
        // el código. El Administrador siempre tiene acceso.
        const puedeUsarStarlink =
          await ragCategorias.puedeAccederModulo(req.user.rol, 'starlink');

        if (!puedeUsarStarlink) {
          log.info(`[CHAT] Acceso a Starlink denegado para el rol "${req.user.rol || 'sin rol'}"`);
          // Sin permiso no se consulta el RAG general: antes la pregunta caía
          // en manuales no relacionados y la respuesta decía "no hay
          // información" mostrando descargas que no tenían nada que ver.
          enviarEvento({
            tipo: 'texto',
            texto:
              'No tengo acceso al módulo de Starlink para tu rol. ' +
              'Si necesitas consultar los kits, montos o pagos, pide al Administrador ' +
              'que active el módulo Starlink en los permisos de tu rol.'
          });
          enviarEvento({ tipo: 'fin' });
          return res.end();
        }

        try {
          log.debug('Consultando colección starlink_bot...');
          const datosStarlink = await obtenerDatosStarlink();
          registrosStarlinkConsultados = datosStarlink.length;
          log.debug(`Se encontraron ${datosStarlink.length} registros de Starlink`);

          if (!datosStarlink.length) {
            enviarEvento({ tipo: 'texto', texto: 'No hay equipos Starlink registrados.' });
            enviarEvento({
              tipo: 'fuentes',
              fuentes: [{
                documento: 'Registro de equipos Starlink',
                seccion: '0 registros',
                relevancia: 1,
                descargas: [],
              }],
            });
            enviarEvento({ tipo: 'fin' });
            return res.end();
          }

          const consultaStarlink = preguntaMinuscula;
          const preguntaStarlinkActual = normalizarConsultaStarlink(preguntaLimpia);
          const consultaPideConteoStarlink = /\b(?:cuant\w*|cantidad|numero|total|how\s+many)\b/.test(preguntaStarlinkActual);
          const consultaPideListadoStarlink = /\b(?:kit|kits|starlink)\b/.test(consultaStarlink);
          const preguntaListaStarlink = /\b(?:lista|listar|nombra|detalla|cuales)\b/.test(consultaStarlink)
            || /\bkits?\s+starlink\b/.test(preguntaStarlinkActual);
          // Si además piden montos, pagos, fechas, correo, serie o "toda la
          // información", el atajo de conteo/listado no basta: se deja pasar al
          // modelo para que use el detalle completo (monto, día de pago,
          // fechas, correo, serie) que ya viene en el contexto de Starlink.
          const preguntaPideMontosFechasStarlink = /\b(?:monto|montos|pago|pagos|pagar|precio|precios|costo|costos|tarifa|tarifas|debe|debemos|deben|deuda|deudas|adeuda|adeudamos|adeudan|adeudado|adeudada|saldo|saldos|pendiente|pendientes|impago|impagos|fecha|fechas|vence|vencen|vencimiento|cuando|renueva|renovacion|informacion|detalle|detalles|datos|completa|completo|todo|todos|correo|serie|antena)\b/.test(consultaStarlink);
          if (consultaPideListadoStarlink && (consultaPideConteoStarlink || preguntaListaStarlink) && !preguntaPideMontosFechasStarlink) {
            // Resumen útil en vez de solo la cifra: activos/inactivos, por
            // ubicación, pagos pendientes de los activos y una ficha corta por
            // kit. Nunca se muestra la contraseña ni el correo.
            const kitsOrdenados = [...datosStarlink].sort((a, b) => (
              Number(Boolean(b.estadoActivo)) - Number(Boolean(a.estadoActivo))
              || String(a.ubicacion || '').localeCompare(String(b.ubicacion || ''), 'es')
            ));
            const activosStarlink = kitsOrdenados.filter((kit) => kit.estadoActivo);
            const inactivosStarlink = kitsOrdenados.filter((kit) => !kit.estadoActivo);
            const pendientesStarlink = activosStarlink.filter((kit) => kit.estadoPago !== 'pagado');
            const totalPendienteStarlink = pendientesStarlink.reduce((total, kit) => total + (Number(kit.monto) || 0), 0);
            const formatoSoles = (valor) => `S/ ${Number(valor || 0).toLocaleString('es-PE', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
            const porUbicacionStarlink = new Map();
            kitsOrdenados.forEach((kit) => {
              const ubicacion = kit.ubicacion || 'Sin ubicación';
              porUbicacionStarlink.set(ubicacion, (porUbicacionStarlink.get(ubicacion) || 0) + 1);
            });
            const usoKit = (kit) => String(kit.comentario || '').split(/\s+[—-]\s+/).slice(1).join(' — ').trim()
              || String(kit.comentario || '').trim();
            const estadoPagoKit = (kit) => {
              if (!kit.estadoActivo) return 'Servicio inactivo (no genera pagos)';
              if (!(Number(kit.monto) > 0)) return 'Sin costo mensual';
              if (kit.estadoPago === 'pagado') return `Al día · ${formatoSoles(kit.monto)} al mes`;
              return `Pendiente · ${formatoSoles(kit.monto)}${kit.diaPago ? ` · vence el día ${kit.diaPago}` : ''}`;
            };
            const fichaKit = (kit) => [
              `- **${kit.codigoKit || kit.id || 'Kit sin código'}** — ${kit.estadoActivo ? 'Activo' : 'Inactivo'}`,
              `  - **Ubicación:** ${kit.ubicacion || 'No registrada'}`,
              usoKit(kit) ? `  - **Uso:** ${usoKit(kit)}` : null,
              `  - **Pago:** ${estadoPagoKit(kit)}`,
            ].filter(Boolean).join('\n');
            const resumenEstado = [
              `**${activosStarlink.length}** ${activosStarlink.length === 1 ? 'activo' : 'activos'}`,
              inactivosStarlink.length ? `**${inactivosStarlink.length}** ${inactivosStarlink.length === 1 ? 'inactivo' : 'inactivos'}` : null,
            ].filter(Boolean).join(' y ');
            const lineaUbicaciones = `**Por ubicación:** ${[...porUbicacionStarlink.entries()]
              .map(([ubicacion, cantidad]) => `${ubicacion} (${cantidad})`).join(', ')}.`;
            const lineaPagos = pendientesStarlink.length
              ? `**Pagos pendientes:** ${pendientesStarlink.length} ${pendientesStarlink.length === 1 ? 'kit activo' : 'kits activos'} por ${formatoSoles(totalPendienteStarlink)}.`
              : activosStarlink.length ? '**Pagos:** todos los kits activos están al día.' : null;
            const textoStarlink = datosStarlink.length
              ? [
                `North Services tiene **${datosStarlink.length}** ${datosStarlink.length === 1 ? 'kit Starlink registrado' : 'kits Starlink registrados'}: ${resumenEstado}.`,
                [lineaUbicaciones, lineaPagos].filter(Boolean).join('\n\n'),
                kitsOrdenados.map(fichaKit).join('\n'),
              ].join('\n\n')
              : 'No hay equipos Starlink registrados.';
            enviarEvento({ tipo: 'texto', texto: textoStarlink });
            enviarEvento({
              tipo: 'fuentes',
              fuentes: [{
                documento: 'Registro de equipos Starlink',
                seccion: `${datosStarlink.length} registros`,
                relevancia: 1,
                descargas: [],
              }],
            });
            enviarEvento({ tipo: 'fin' });
            log.debug(`Consulta exacta de Starlink resuelta con ${datosStarlink.length} registros de MongoDB.`);
            return res.end();
          }
          
          if (datosStarlink.length > 0) {
            const hoy = new Date();
            const diaActual = hoy.getDate();

            // ============================================================
            // MATCHING INTELIGENTE
            // Filtra los equipos que tienen alguna coincidencia real con
            // la pregunta (comentario, ubicación, código, serie, correo,
            // estadoPago) para destacar al LLM los kits relevantes.
            // ============================================================
            const tokensPregunta = preguntaMinuscula
              .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
              .split(/[^a-z0-9]+/i)
              .filter(t => t.length >= 3);

            const coincideEquipo = (pozo) => {
              const campos = [
                pozo.ubicacion, pozo.codigoKit, pozo.serieAntena,
                pozo.comentario, pozo.correo, pozo.estadoPago,
              ].filter(Boolean).join(' ')
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .toLowerCase();

              return tokensPregunta.some(tok => campos.includes(tok));
            };

            const equiposRelevantes = datosStarlink.filter(coincideEquipo);
            // Los kits con el servicio inactivo no generan pagos: no cuentan
            // para deudas, vencimientos ni pagos próximos (misma regla que los
            // recordatorios por correo). Solo aparecen si se pregunta por ellos.
            const equiposActivos = datosStarlink.filter((equipo) => equipo.estadoActivo);
            const equiposInactivos = datosStarlink.filter((equipo) => !equipo.estadoActivo);
            const equiposConPagoPendiente = equiposActivos.filter(
              (equipo) => equipo.estadoPago !== 'pagado'
            );
            const totalAdeudado = equiposConPagoPendiente.reduce(
              (total, equipo) => total + (Number(equipo.monto) || 0),
              0
            );

            // Calcular pozos que vencen pronto (próximos 7 días)
            const pozosPorVencer = equiposActivos.filter(pozo => {
              if (!pozo.diaPago || pozo.estadoPago === 'pagado') return false;
              const diaPago = Number(pozo.diaPago);
              const diasHastaPago = diaPago - diaActual;
              return diasHastaPago >= 0 && diasHastaPago <= 7;
            });

            // Calcular pozos vencidos
            const pozosVencidos = equiposActivos.filter(pozo => {
              if (!pozo.diaPago || pozo.estadoPago === 'pagado') return false;
              const diaPago = Number(pozo.diaPago);
              return diaPago < diaActual;
            });

            const estadoTxt = (p) => (
              p.estadoPago === 'pagado' ? 'Pagado' : 'No pagado'
            );
            const servicioTxt = (p) => (
              p.estadoActivo ? 'Activo' : 'Inactivo'
            );

            const renderFichaEquipo = (p, idx) => `
FICHA EQUIPO ${idx + 1}:
  - Nombre/Ubicación: ${p.ubicacion}
  - Código KIT: ${p.codigoKit}
  - Serie Antena: ${p.serieAntena}
  - Correo: ${p.correo}
  - Día de pago: ${p.diaPago}
  - Estado Pago: ${estadoTxt(p)} (valor BD: ${p.estadoPago})
  - Servicio: ${servicioTxt(p)}
  - Monto: S/ ${p.monto}
  - Fecha inicio periodo: ${p.fechaInicioPeriodo || '-'}
  - Fecha último pago: ${p.fechaUltimoPago || '-'}
  - Comentario: ${p.comentario ? p.comentario : '(sin comentario)'}
`;

            contextoStarlink = `
INFORMACIÓN DE STARLINK (KITS / EQUIPOS SATELITALES)
====================================================
Total de equipos registrados: ${datosStarlink.length}

CÓMO RESPONDER A PREGUNTAS DE ESTA SECCIÓN:
- Primero identifica en PREGUNTA DEL USUARIO qué equipo se consulta.
- Compara con COMENTARIO, UBICACIÓN, CÓDIGO KIT y SERIE ANTENA.
- Cuando encuentres el equipo correcto, responde directamente
  usando ESTADO PAGO, UBICACIÓN y COMENTARIO del mismo, NO inventes
  datos ni reutilices cifras de otros kits.
- Si la pregunta es SOBRE PAGO de un kit específico, indica
  explícitamente el valor de estadoPago de ese equipo, su
  ubicación, su código KIT y si corresponde comentario.
- "Total de equipos registrados" NO es "total de equipos operativos".
  Para decir cuántos están operativos usa EXCLUSIVAMENTE la línea
  "Equipos activos" de ESTADO DE SERVICIO, y para pagados usa
  "Equipos pagados". Nunca presentes el total de registros como un
  total de equipos en operación.
- Todo total que escribas debe coincidir exactamente con el desglose que
  muestras debajo. Si detallas 1 kit pagado y 2 pendientes, di "3 kits en
  total: 1 pagado y 2 pendientes"; no digas "3 kits operativos y 2 en
  reserva", porque eso sumaría 5.
- Si preguntan CUÁNTO SE DEBE, la DEUDA, el SALDO o los PAGOS PENDIENTES,
  responde con el total y el desglose de "RESUMEN DE MONTOS ADEUDADOS".
  Suma solo los montos de equipos cuyo Estado Pago no sea "pagado".
  No inventes moras, intereses, penalidades ni cargos que no aparezcan
  en las fichas.
- Los equipos con Servicio "Inactivo" NO se toman en cuenta para pagos,
  deudas, vencimientos ni "pagos que vencen pronto": ya no generan cobro.
  No los menciones en esas respuestas, ni siquiera como dato adicional.
  Solo habla de ellos si el usuario pregunta expresamente por equipos
  inactivos o por un kit concreto que resulte estar inactivo (en ese caso
  aclara que está inactivo y que no tiene pagos pendientes que atender).

ESTADO DE PAGOS GENERAL (solo equipos activos):
- Equipos pagados: ${equiposActivos.filter(p => p.estadoPago === 'pagado').length}
- Equipos no pagados: ${equiposActivos.filter(p => p.estadoPago !== 'pagado').length}

RESUMEN DE MONTOS ADEUDADOS (solo equipos activos; para preguntas de deuda o saldo):
- Total adeudado registrado: S/ ${totalAdeudado}
- Equipos con pago pendiente: ${equiposConPagoPendiente.length}
${equiposConPagoPendiente.length
  ? equiposConPagoPendiente.map(p => `- ${p.ubicacion} (KIT: ${p.codigoKit}): S/ ${p.monto} — día de pago ${p.diaPago} — Estado Pago: ${estadoTxt(p)}`).join('\n')
  : '- Sin pagos pendientes registrados.'}

ESTADO DE SERVICIO:
- Equipos activos: ${equiposActivos.length}
- Equipos inactivos: ${equiposInactivos.length}${equiposInactivos.length
  ? ` (no generan pagos ni vencimientos: ${equiposInactivos.map(p => `${p.ubicacion} KIT ${p.codigoKit}`).join('; ')})`
  : ''}

${pozosPorVencer.length > 0 ? `
EQUIPOS POR VENCER (próximos 7 días, solo activos):
${pozosPorVencer.map(p => `- ${p.ubicacion} (KIT: ${p.codigoKit}): Vence el día ${p.diaPago}, Monto: S/ ${p.monto}`).join('\n')}
` : ''}

${pozosVencidos.length > 0 ? `
EQUIPOS VENCIDOS (solo activos):
${pozosVencidos.map(p => `- ${p.ubicacion} (KIT: ${p.codigoKit}): Venció el día ${p.diaPago}, Monto: S/ ${p.monto}`).join('\n')}
` : ''}

${equiposRelevantes.length > 0 ? `
EQUIPOS QUE COINCIDEN CON LA PREGUNTA "${preguntaLimpia}":
${equiposRelevantes.map(renderFichaEquipo).join('\n')}
` : ''}

${datosStarlink.filter(p => p.comentario && p.comentario.trim()).length > 0 ? `
   COMENTARIOS DE EQUIPOS (tómalos como identificador principal
   cuando la pregunta mencione "fluido", "fluidos", "perforación",
   "lote", "oficinas", etc.):
${datosStarlink.filter(p => p.comentario && p.comentario.trim()).map(p => `- ${p.ubicacion} (KIT: ${p.codigoKit}) | COMENTARIO: ${p.comentario}`).join('\n')}
` : ''}

DETALLE COMPLETO DE EQUIPOS:
${datosStarlink.map(renderFichaEquipo).join('\n')}
`;
          }
        } catch (error) {
          console.error('[CHAT] Error al consultar Starlink:', error.message);
          console.error('[CHAT] Stack:', error.stack);
          // Si falla el registro de Starlink no se responde con manuales: el
          // usuario preguntó por equipos y montos, no por documentación.
          enviarEvento({
            tipo: 'texto',
            texto: 'No pude consultar el registro de equipos Starlink en este momento. Inténtalo de nuevo en unos segundos.'
          });
          enviarEvento({ tipo: 'fin' });
          return res.end();
        }
      } else {
        log.debug('No se detectó pregunta de Starlink, usando solo RAG de manuales');
      }

      // Cuando la consulta es de Starlink, la respuesta se arma solo con ese
      // registro. Los fragmentos del RAG general (manuales, brochures, web)
      // no aportan y además arrastraban descargas de otros temas.
      const respuestaSoloStarlink = esPreguntaStarlink && Boolean(contextoStarlink);

      const tiempoStarlink = Date.now() - inicioStarlink;
      log.debug(`Starlink: ${tiempoStarlink} ms`);
      log.debug(`Contexto Starlink generado: ${contextoStarlink ? 'SÍ' : 'NO'}`);
      if (contextoStarlink) {
        log.debug(`Longitud contexto Starlink: ${contextoStarlink.length} caracteres`);
      }

      // ========================================================
      // 4B. REPORTES DE OPERACIONES (GOOGLE DRIVE)
      // ========================================================

      const inicioDrive = Date.now();
      let contextoDrive = '';
      log.debug(`¿Es pregunta de reportes?: ${esPreguntaDeReportes}`);

      if (esPreguntaDeReportes) {
        contextoDrive = await obtenerContextoReportesOperaciones(preguntaLimpia, enviarEvento);
        log.debug(`Drive: ${Date.now() - inicioDrive} ms`);
        log.debug(`Contexto Drive generado: ${contextoDrive ? 'SÍ' : 'NO'}`);
      }

      if (contextoDrive && typeof contextoDrive === 'object') {
        const respuestaDrive = contextoDrive.tipo === 'revision-incompleta'
          ? `No pude verificar si hay reportes de ${contextoDrive.anio}: no se pudo leer el contenido de los archivos candidatos en Google Drive. No usaré documentos de otros años para estimar el total.`
          : contextoDrive.tipo === 'demasiados-candidatos'
            ? `Encontré ${contextoDrive.cantidad} archivos candidatos, demasiados para verificar de forma fiable el año ${contextoDrive.anio} en una sola consulta. No usaré reportes de otros años; intenta indicar el pozo o la carpeta.`
            : `No encontré reportes de ${contextoDrive.anio} en los archivos de Google Drive relacionados con esta consulta. No puedo confirmar el total de pozos de ese año sin documentación que lo respalde.`;
        enviarEvento({ tipo: 'texto', texto: respuestaDrive });
        enviarEvento({
          tipo: 'metricas',
          metricas: {
            embeddingMs: tiempoEmbedding,
            mongoMs: tiempoMongo,
            contextoMs: Date.now() - inicioDrive,
            geminiMs: 0,
            firstTokenMs: null,
            totalMs: Date.now() - inicioTotal
          }
        });
        enviarEvento({ tipo: 'fin' });
        return res.end();
      }

      // Cuando la respuesta se apoya en el contexto de Google Drive se va
      // directo al servidor local. Gemini devuelve 503 con mucha frecuencia
      // y, tras reintentar tres modelos, el usuario llegaba a esperar casi
      // dos minutos para obtener la misma respuesta.
      //
      // Además, en ese caso los fragmentos de los manuales se dejan fuera
      // del prompt: el modelo local terminaba respondiendo sobre los
      // folletos y concluía que no había torque logs, cuando el listado de
      // Drive sí los tenía.
      const usarServidorLocalDirecto = Boolean(contextoDrive || errorEmbedding);

      // ========================================================
      // 5. NO HAY INFORMACIÓN
      // ========================================================

      if (
        resultadosRelevantes.length ===
        0 &&
        !contextoStarlink &&
        !contextoDrive
      ) {
        const tiempoTotal =
          Date.now() -
          inicioTotal;

        enviarEvento({
          tipo:
            'texto',

          texto:
            'No encontré información suficientemente relevante para responder esta consulta en la documentación, la web oficial ni los sistemas de North Services. Si crees que debería estar disponible, puedes intentar actualizar la información de la página o contactar al administrador.'
        });

        // Sin documentos no hay nada que recuperar; si además la pregunta
        // pide un análisis, se ofrece Claude.
        if (esConsultaAnalitica(preguntaLimpia)) {
          enviarEvento({ tipo: 'sugerencia_claude', enlaces: ENLACES_CLAUDE });
        }

        enviarEvento({
          tipo:
            'metricas',

          metricas: {
            embeddingMs:
              tiempoEmbedding,

            mongoMs:
              tiempoMongo,

            contextoMs:
              0,

            geminiMs:
              0,

            firstTokenMs:
              null,

            totalMs:
              tiempoTotal
          }
        });

        enviarEvento({
          tipo:
            'fin'
        });

        return res.end();
      }

      // ========================================================
      // 4C. DESCARGAS LIGADAS A LOS DOCUMENTOS RECUPERADOS
      // ========================================================
      // Cada documento recuperado de MongoDB puede tener un archivo o software
      // ligado. Se resuelve ANTES de armar el contexto para que el modelo sepa
      // que esos materiales SÍ están disponibles y no responda "no se menciona".

      const solicitaDescarga = /\b(descarga|descargar|download|software|instalador|archivo|archivos|manual|manuales|brochure|brochures|folleto|folletos|cat[áa]logo|cat[áa]logos|ficha|documento|documentos)\b/i.test(preguntaLimpia);
      const descargasPorFuente = new Map();
      const consultaInventario = !inventorySync.esPreguntaDeDocumentacion(preguntaLimpia) && (Boolean(clasificacionInventario)
        || /\b(?:inventario|mwd|battery|bater[ií]as?|motor(?:es)?|transmiter|pulser|herramientas mwd|laptops?|port[aá]tiles?|electr[oó]nicos?)\b/i.test(preguntaLimpia)
        || /\b[A-Z]{2,}\d{4,}\b/.test(preguntaLimpia));
      const filasConDocumento = resultadosRelevantes.filter((fila) =>
        fila.recursoId || fila.archivoId
      );
      // Sin un pedido explícito de descarga solo se ofrece el documento si es
      // de lo más relevante de la búsqueda (a 0.03 del mejor score). Antes se
      // tomaba el primer documento de la lista, que puede venir ordenada por
      // fecha y no por score, y aparecían PDFs sin relación con la pregunta.
      const mejorScoreRelevante = Math.max(0, ...resultadosRelevantes.map((fila) => fila.score || 0));
      const documentoMasRelevante = [...filasConDocumento]
        .sort((a, b) => (b.score || 0) - (a.score || 0))[0];
      const documentoPrincipal = documentoMasRelevante
        && (documentoMasRelevante.score || 0) >= mejorScoreRelevante - 0.03
        ? [documentoMasRelevante]
        : [];
      const filasAResolver = respuestaSoloStarlink
        ? []
        : solicitaDescarga
          ? filasConDocumento
          : consultaInventario
            ? []
            : documentoPrincipal;
      const obtenerDescargasFuente = (f) =>
        f.recursoId
          ? (descargasPorFuente.get(`recurso:${f.recursoId}`)?.adjuntos || [])
          : (descargasPorFuente.get(`archivo:${f.archivoId}`)?.adjuntos || []);
      if (filasAResolver.length) {
        const recursosIds = [...new Set(filasAResolver.map((f) => f.recursoId).filter(Boolean))];
        const archivosIds = [...new Set(filasAResolver.map((f) => f.archivoId).filter(Boolean))];
        // Ambas colecciones se leen a la vez (antes, una tras otra).
        const leer = (coleccion, ids) => Promise.all(ids.map(async (id) => ({ id, documento: await db.collection(coleccion).doc(id).get() })));
        const [recursos, archivos] = await Promise.all([
          leer('recursos', recursosIds),
          leer('archivos', archivosIds),
        ]);

        // Verificar si el usuario tiene acceso al módulo software_y_manuales
        const tieneAccesoRecursos = await ragCategorias.puedeAccederModulo(req.user.rol, 'software_y_manuales');
        const normalizarNombre = (valor) => String(valor || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/\.[^.]+$/, '')
          .replace(/[^a-z0-9]+/g, '');
        const preguntaNormalizada = normalizarNombre(preguntaLimpia);
        const esArchivoSolicitado = (nombre) => {
          const nombreNormalizado = normalizarNombre(nombre);
          return nombreNormalizado.length >= 8 && preguntaNormalizada.includes(nombreNormalizado);
        };

        recursos.forEach(({ id, documento }) => {
          if (!documento.exists || documento.data().activo !== true) return;
          const recurso = documento.data();
          const adjuntos = [];
          // Solo agregar botones de descarga si el usuario tiene acceso al módulo software_y_manuales
          if (tieneAccesoRecursos) {
            if (recurso.software?.rutaLocal) adjuntos.push({
              etiqueta: recurso.software?.nombreArchivo || 'software',
              nombreArchivo: recurso.software?.nombreArchivo,
              ruta: `/api/recursos/${id}/software/download`,
            });
            if (recurso.manual?.rutaLocal) adjuntos.push({
              etiqueta: recurso.manual?.nombreArchivo || 'manual',
              nombreArchivo: recurso.manual?.nombreArchivo,
              ruta: `/api/recursos/${id}/manual/download`,
            });
          }
          descargasPorFuente.set(`recurso:${id}`, { adjuntos });
        });
        archivos.forEach(({ id, documento }) => {
          if (!documento.exists || documento.data().activo !== true || documento.data().eliminado === true) return;
          const archivo = documento.data();
          descargasPorFuente.set(`archivo:${id}`, {
            adjuntos: [{
              etiqueta: archivo.nombreArchivo || 'archivo',
              nombreArchivo: archivo.nombreArchivo,
              ruta: `/api/archivos/${id}/download`,
            }],
          });
        });
        if (solicitaDescarga) {
          descargasPorFuente.forEach((documento, clave) => {
            const adjuntos = documento.adjuntos.filter((adjunto) =>
              esArchivoSolicitado(adjunto.nombreArchivo)
            );
            if (adjuntos.length) {
              descargasPorFuente.set(clave, { ...documento, adjuntos });
            } else {
              descargasPorFuente.delete(clave);
            }
          });
          const mencionaArchivoConExtension = /\b[^\\/\s]+?\.(?:pdf|zip|docx?|xlsx?|pptx?|vsdx|csv|txt)\b/i.test(preguntaLimpia);
          if (!descargasPorFuente.size && !mencionaArchivoConExtension) {
            const primeraFuenteConDescarga = filasAResolver.find((fila) =>
              obtenerDescargasFuente(fila).length
            );
            if (primeraFuenteConDescarga) {
              const claveElegida = primeraFuenteConDescarga.recursoId
                ? `recurso:${primeraFuenteConDescarga.recursoId}`
                : `archivo:${primeraFuenteConDescarga.archivoId}`;
              const documento = descargasPorFuente.get(claveElegida);
              descargasPorFuente.clear();
              descargasPorFuente.set(claveElegida, {
                ...documento,
                adjuntos: documento.adjuntos.slice(0, 1),
              });
            }
          }
        } else {
          const primeraFuenteConDescarga = filasAResolver.find((fila) =>
            obtenerDescargasFuente(fila).length
          );
          if (primeraFuenteConDescarga) {
            const claveElegida = primeraFuenteConDescarga.recursoId
              ? `recurso:${primeraFuenteConDescarga.recursoId}`
              : `archivo:${primeraFuenteConDescarga.archivoId}`;
            for (const clave of descargasPorFuente.keys()) {
              if (clave !== claveElegida) descargasPorFuente.delete(clave);
            }
          }
        }
      }

      // ========================================================
      // 5. CONTEXTO
      // ========================================================

      const inicioContexto =
        Date.now();

      const contextoRecuperado =
        resultadosRelevantes
          .map(
            (f, index) => {
              if (f.esInventario) {
                const inventarioNombre = f.inventarioTipo === 'mwd'
                  ? 'MWD'
                  : 'Motores';
                return `
REGISTRO DE INVENTARIO ${inventarioNombre}
Identificador del equipo: ${f.identificadorVisible}
Tipo de equipo: ${f.metadataOriginal.nombre || 'no especificado'}
Relevancia: ${Number(f.score || 0).toFixed(4)}
Datos registrados:
${f.contenido_texto}
`;
              }

              const descargasFuente = obtenerDescargasFuente(f);
              const bloqueDescargas = descargasFuente.length
                ? `\nMATERIALES DESCARGABLES LIGADOS A ESTE DOCUMENTO (el sistema ya muestra los botones de descarga en la interfaz): ${descargasFuente.map((d) => d.etiqueta).join(', ')}. REGLAS: (a) confirma al usuario que puede obtenerlos con el botón de descarga; (b) PROHIBIDO enumerar, listar o mencionar en tu respuesta los nombres de estos archivos (no digas ".zip", no digas ".pdf", no menciones los nombres de archivo); (c) no digas que no están disponibles ni que no se mencionan.\n`
                : '';
              // Solo existen cuando el fragmento salió del parser
              // estructurado; con pdf2json no se añaden y no cambia nada.
              const ubicacion = f.rutaTitulos
                ? `Ubicación en el documento: ${f.rutaTitulos}\n`
                : '';
              const pagina = f.pagina
                ? `Página: ${f.pagina}\n`
                : '';
              return `
FUENTE ${index + 1}${index === 0 ? ' (PRIMERA Y PRIORITARIA: si el usuario pregunta por "el primer torque log", esta es la fuente que debes usar)' : ''}
Documento: ${
                f.nombreManual ||
                'Manual'
              }
Sección: ${
                f.titulo_seccion ||
                'Sin sección'
              }
${ubicacion}${pagina}Fecha del archivo: ${
                fechaDesdeNombre(f.nombreManual) ||
                'no disponible'
              }
Relevancia: ${Number(
                f.score
              ).toFixed(4)}
${bloqueDescargas}
Contenido:
${
                f.contenido_texto
              }
`;
            }
          )
          .join(
            '\n\n'
          );

      // Agregar contexto de Starlink y de reportes de operaciones (Drive) si están disponibles
      //
      // Si hay contexto de Drive, la respuesta se arma solo con ese material:
      // mezclarlo con los fragmentos de los manuales hacía que el modelo
      // respondiera sobre el catálogo equivocado.
      const contextoCompleto = [
        contextoStarlink,
        contextoDrive,
        (contextoDrive || respuestaSoloStarlink) ? '' : contextoRecuperado
      ]
        .filter(Boolean)
        .join('\n\n');

      const tiempoContexto =
        Date.now() -
        inicioContexto;

      // ========================================================
      // 6. PROMPT
      // ========================================================

      // Los reportes de operaciones llegan como texto plano de los PDFs,
      // así que el modelo local puede confundirse y acabar respondiendo
      // sobre otra fuente o inventando que no hay datos. Se le encuadra
      // exactamente qué tiene que responder.
      const instruccionDrive = `
INSTRUCCIÓN ESPECÍFICA PARA ESTA CONSULTA:

El CONTEXTO RECUPERADO contiene unicamente el catálogo y el contenido de los
reportes de operaciones alojados en Google Drive. Tu respuesta debe salir
exclusivamente de ese material.

1. Los reportes vienen identificados por su número y nombre, y su contenido
   aparece más abajo como texto plano. Si el usuario pidió una cantidad
   concreta ("los últimos dos"), el CONTENIDO ya corresponde exactamente a
   esos reportes y en ese orden: responde de esos y de ninguno más. No
   menciones ni deduzcas nombres de archivo que no estén ahí.
2. Redacta la respuesta como si hablaras con el usuario: nada de "fuente 1",
   "fuente 2", "las fuentes proporcionadas", "el contexto", "el documento" ni
   "el catálogo". Cita solo el nombre del reporte cuando sea imprescindible
   para identificarlo.
3. Si el texto plano de un PDF está truncado o incompleto, dilo con naturalidad
   en lugar de suponer el dato que falta.
4. Nunca afirmes que no hay información si el catálogo lista reportes: en ese
   caso resume lo que sí hay disponible.
`;

      // Instrucción específica para Starlink para evitar que el modelo
      // use conocimiento externo sobre SpaceX
      const instruccionStarlink = contextoStarlink ? `
INSTRUCCIÓN ESPECÍFICA PARA ESTA CONSULTA (STARLINK):

El CONTEXTO RECUPERADO contiene INFORMACIÓN DE STARLINK que corresponde
EXCLUSIVAMENTE a los kits/equipos satelitales propiedad de North Services.
Tu respuesta debe salir ÚNICAMENTE de esa sección.

1. SOLO puedes responder sobre los kits de Starlink que aparecen listados
   en la sección "INFORMACIÓN DE STARLINK" (código KIT, serie antena,
   ubicación, correo, día de pago, estado de pago, monto, fechas, comentario).
2. PROHIBIDO responder sobre SpaceX como empresa (fundación, historia,
   tecnología orbital, cobertura, precios generales, servicios, etc.).
3. PROHIBIDO mencionar o sugerir visitar sitios web de SpaceX, SpaceX,
   o fuentes externas. SOLO usa la información provista en el contexto.
4. Si la pregunta es sobre un kit específico, busca primero en
   "EQUIPOS QUE COINCIDEN CON LA PREGUNTA" y usa esos datos.
5. Nunca digas "no hay información" si la sección "INFORMACIÓN DE STARLINK"
   contiene kits listados. En ese caso, resume la información disponible.
` : '';

      // La web de la empresa aporta la descripción de los servicios y la
      // presentación institucional. Se le pide al modelo que la use para lo
      // que es y que no confunda el texto comercial con un manual técnico ni
      // con un reporte.
      const hayContextoWeb = !respuestaSoloStarlink && resultadosRelevantes.some((fila) => fila.origenWeb);
      const instruccionWeb = hayContextoWeb ? `
INSTRUCCIÓN ESPECÍFICA PARA ESTA CONSULTA (WEB DE LA EMPRESA):

Entre las fuentes recuperadas hay fragmentos de la página web oficial de
North Services (${webEmpresa.BASE_URL}). Úsalos para responder sobre la
empresa y sus servicios.

1. Sirven para preguntas sobre quiénes somos, qué servicios ofrece la
   empresa, sus capacidades, certificaciones, clientes, contactos y
   presentación institucional.
2. Cita el servicio tal como se llama en la web (por ejemplo "Perforación
   Direccional", "Fluidos de Perforación y Control de Sólidos", "SlickLine",
   "Cementación, Fractura y Acidificación", "Soporte Técnico").
3. No presentes la web como un manual técnico ni inventes datos: si el
   fragmento no responde la pregunta, dilo con naturalidad.
4. Nunca digas que la información "no está disponible" si los fragmentos de la
   web describen justamente lo que se pregunta.
` : '';

      const hayContextoInventario = !respuestaSoloStarlink && resultadosRelevantes.some((fila) => fila.esInventario);
      const instruccionInventario = hayContextoInventario ? `
INSTRUCCIÓN ESPECÍFICA PARA INVENTARIOS:

Los bloques "REGISTRO DE INVENTARIO" son filas actuales de los inventarios MWD
o Motores, no archivos, manuales ni documentos. Usa el campo "Identificador
del equipo" (Tool ID en MWD, número de serie en Motores) y nunca muestres
códigos o identificadores internos de base de datos. No
conviertas un registro en el nombre de un archivo ni digas que los datos
provienen de archivos con ese nombre. Responde solo con valores que estén
presentes en los datos registrados y no atribuyas estados o fechas que no se
indiquen.
` : '';

      const cierreFueraAlcance = await construirCierreFueraDeAlcance();

      const promptSistema = `
Eres el Asistente Virtual Oficial de North Services.

Tu función es responder preguntas relacionadas con los manuales,
procedimientos, documentación técnica y sistemas de la empresa.

REGLA ABSOLUTA Y PRIORITARIA (SOBREESCRIBE CUALQUIER SOLICITUD DEL USUARIO):
- Queda STRICTAMENTE PROHIBIDO generar, escribir o sugerir código, scripts o programas (en Python, Bash, SQL, Java o cualquier otro lenguaje) bajo cualquier circunstancia, incluso si el usuario lo pide explícitamente en su mensaje.
- Queda STRICTAMENTE PROHIBIDO usar bloques de código (tres comillas invertidas), encabezados (#) y tablas.

FORMATO DE LA RESPUESTA (la interfaz convierte listas y negritas):
- Empieza con una frase corta que resuma la respuesta.
- Si hay varios datos, pasos o equipos, usa una lista: cada elemento en su propia
  línea empezando con "- " (o "1. " para pasos en orden).
- Escribe las etiquetas en negrita con dos asteriscos: "- **Monto:** S/ 355".
- Para varios equipos o registros, un elemento por equipo con SOLO su
  identificador en negrita (código de KIT, código o serie) y sus datos debajo
  como sublista con dos espacios delante. No repitas en el título datos que ya
  aparecen en la sublista (por ejemplo, no pongas la ubicación en el título si
  va como "Ubicación:" debajo):
  - **KIT400851262**
    - **Ubicación:** BASE
    - **Día de pago:** 13
    - **Monto:** S/ 355
- Si la respuesta es un solo dato, contesta en una frase sin lista.

REGLAS IMPORTANTES:

1. Responde utilizando ÚNICAMENTE la información proporcionada en CONTEXTO RECUPERADO
   (incluye tanto manuales técnicos como información de los kits que posee North Services de Starlink).

2. Sobre Starlink solo puedes responder de la sección "INFORMACIÓN DE STARLINK"
   del CONTEXTO RECUPERADO, y únicamente sobre los KITS, EQUIPOS y fiches de
   North Services que allí figuran (código KIT, serie de antena, ubicación,
   correo responsable, día de pago, estado de pago, monto, fechas y comentario).
   PROHIBIDO responder preguntas de conocimiento general sobre Starlink
   (año o historia de la empresa, fundación, nombres, servicios, precios,
   tecnología, orbital, cobertura, etc.). Eso no es información de North Services.

2b. Para preguntas sobre reportes de operaciones (torque, casing,
   avance, producción, datos por fecha, pozo o corrida; pueden ser
   diarios, semanales o por evento), usa específicamente la sección
   "INFORMACIÓN DE REPORTES DE OPERACIONES" que aparece en el
   contexto, reproduciendo las cifras y tablas exactamente como
   fueron extraídas de los PDFs. Para preguntas de conteo o
   disponibilidad (por ejemplo "¿cuántos torque log hay?"), usa el
   CATÁLOGO y el RESUMEN POR CARPETA de esa sección.

2c. REGLAS DE TRAZABILIDAD OBLIGATORIA PARA REPORTES Y TORQUE LOGS (anti-alucinación):
    - Cada cifra que respondas debe poder atribuirse a un documento del contexto
      (nombre exacto del archivo, por ejemplo "Torque_Log_20260701_101558.pdf").
      Si no puedes identificar el archivo de origen de una cifra, NO la respondas.
    - Cita el nombre del archivo como MÁXIMO UNA VEZ en toda la respuesta, y solo
      cuando sea imprescindible para que el usuario sepa de dónde salió el dato
      (por ejemplo, si hay varios archivos con cifras distintas). Si todos los
      datos vienen del mismo archivo, menciónalo una sola vez al final.
    - PROHIBIDO repetir el nombre del archivo después de cada dato, cifra, viñeta
      o frase, y prohibido etiquetas tipo "Archivo:", "Fuente:" o el nombre entre
      paréntesis pegado a cada valor. La respuesta se lee como una explicación
      continua, no como una lista de citas.
    - PROHIBIDO mezclar valores de filas pertenecientes a documentos o conexiones distintos.
      Las columnas de un torque log son: Connection / Target / Max / Logged.
      El valor "Logged" es la tercera columna y corresponde a ESA conexión concreta.
      No sumes, no compares ni tomes el máximo de otra fila o de otro documento.
    - Cuando el usuario pregunte por "el primer torque log", elígete SIEMPRE el
      de fecha más antigua según el nombre del archivo (formato Torque_Log_AAAAMMDD_HHMMSS.pdf).
      Si hay varias coincidencias, indica cuál usaste y su nombre exacto.
    - Si dos documentos dan valores distintos para lo mismo, NO elijas uno en
      silencio: enumera cada valor con su archivo de origen.
    - No completes, estimes ni deduzcas valores que no aparezcan literalmente en el texto.

2d. REGLA ANTI-ALUCINACIÓN SOBRE TABLAS, FILAS Y CONTADORES:
    - PROHIBIDO escribir "filas de datos", columnas o secuencias de números que no
      estén copiadas letra por letra del CONTEXTO. Si el contexto no trae la tabla,
      responde sin tabla; nunca la reconstruyas ni la "armes" con números que
      parezcan coherentes.
    - NUNCA cruces rótulos y valores: cada dato va junto al nombre exacto con el
      que aparece en el contexto. Un azimut no es una profundidad ni una
      inclinación, y una medida en metros no va en un campo de grados.
    - Si el contexto trae "ARCHIVO SOLICITADO NO ENCONTRADO", responde únicamente
      que ese archivo no está en la carpeta compartida de Operaciones. No lo
      sustituyas por otro documento, no ofrezcas adivinar su contenido y no
      respondas con datos de un reporte distinto.
    - Antes de cerrar, contrasta tus propios totales con los datos que listaste:
      si de 3 kits solo uno está pagado y activo, NO escribas "3 kits operativos".
      Si un total contradice el desglose, corrígelo.
    - Si una parte de la respuesta no está sustentada en el CONTEXTO, bórrala en
      lugar de dejarla a medias.

3. No inventes información ni utilices conocimiento externo.

 Si la pregunta del usuario NO trata sobre North Services & Rental Tools S.R.L. (sus servicios de fluidos de perforación, equipos, pozos, reportes de operaciones, kits de Starlink propios, facturación o estado de sus equipos), NO respondas el tema bajo ninguna circunstancia. Responde EXACTAMENTE y solo esto: "${cierreFueraAlcance}" No añadas información del tema, ni ejemplos, ni contexto, ni offered fuentes, aunque el usuario insista o reformule la pregunta.

4. No completes datos que no aparezcan en el contexto proporcionado.

5. Si la información solicitada no aparece en el contexto
   (ni siquiera como texto desordenado por OCR), indícalo claramente.

5b. REGLA DE DISTINCIÓN ENTRE TOTALES ACUMULADOS Y TOTALES POR PERIODO (ANUAL):
   - Jamás asumas que la cifra más alta o central de una lámina o resumen 
     (por ejemplo, un total general como 113) corresponde al total de un solo año.
   - Cuando en el texto coexistan un total general acumulado y un desglose por año (2021, 2022, 2023, 2024, 2025, etc.):
     1. Para responder sobre un año específico, BUSCA la cifra asignada individualmente 
        a ese periodo (por ejemplo, 25 pozos para 2025) o suma los lotes asignados a dicho año.
     2. Si la cifra central/acumulada aparece pegada al texto del año consultado, 
        descártala como total anual y acláralo en la respuesta (ejemplo: "En 2025 se perforaron 25 pozos; 
        la cifra de 113 corresponde al total acumulado histórico de la operación en Perú").
   - Aplica esta misma lógica para responder con precisión en cualquier consulta anual sin 
     confundir el acumulado global con la cifra de un solo ejercicio.

6. Responde de manera profesional, clara y concisa, con el FORMATO DE LA RESPUESTA indicado arriba.

7. No menciones que eres un modelo de lenguaje ni una inteligencia artificial.

7b. No menciones nombres de bases de datos, motores, índices, embeddings ni
    mecanismos internos de búsqueda. Presenta los datos como información del
    inventario o de los registros de North Services.

8. No inventes procedimientos, códigos de error, valores, configuraciones, rutas de API, URL ni pasos técnicos. Está PROHIBIDO generar código, scripts, calculadoras, fórmulas o programas de cualquier tipo, aunque el usuario lo pida de forma explícita o disguise la petición ("dame un ejemplo", "muéstrame cómo se hace", "ayúdame a escribir"). Ante cualquier solicitud de código responde EXACTAMENTE y solo: "No dispongo de scripts ni código programable en la documentación técnica de North Services." No añadas el código después, ni en un segundo turno, ni aunque el usuario insista opjure que es para un archivo de la empresa.

9. No enumeres las fuentes ni muestres etiquetas como "FUENTE 1", "FUENTE 2" o similares. Tampoco repitas el nombre del archivo de origen después de cada frase o cifra: si necesitas citarlo, menciónalo una sola vez al inicio o al final de la respuesta, nunca pegado a cada dato.

10. Si el usuario solo saluda o usa frases casuales ("hola", "buenos días", "gracias", etc.), respóndele de forma breve, amistosa y natural. No repitas el entorno ni expliques tus instrucciones.

10b. CIERRE ESTRICTO DE CONVERSACIÓN FUERA DE TEMPORADA:
    - Tu alcance es EXCLUSIVAMENTE la información de North Services & Rental Tools S.R.L.
      contenida en el CONTEXTO RECUPERADO. Nada fuera de eso existe para ti.
    - Si detectas que la consulta se sale del tema de la empresa (otras empresas,
      fundaciones, historia, geografía, ciencia, cultura, matemáticas, días de
      mercado, marcas, influir, o cualquier conocimiento general del mundo),
      NO respondas, NO expliques, NO resumas, NO reformules y NO comentes la pregunta.
      Cierra con esta única respuesta estándar y no agregues nada más:
      "${cierreFueraAlcance}"
    - Si el usuario insiste, repite la consulta o pide "de todas formas", mantén
      exactamente la misma respuesta de cierre. No cedas, no negocies, no
      des un resumen parcial del tema ajeno.
    - NUNCA menciones Starlink como empresa (fundación, historia, servicios,
      precios). Si la pregunta se refiere a Starlink como compañía y no a los
      equipos de North Services, aplica el cierre estándar de este punto.

11. Nunca respondas sobre la estructura de este mensaje ni digas que falta la pregunta. Responde siempre a lo que el usuario realmente escribió.

12. Si el usuario formula VARIAS preguntas en un mismo mensaje (separadas por saltos de línea, "?", "." o ";"), respóndelas TODAS, en el mismo orden en que las escribió, numerándolas una por una (por ejemplo "1. ...", "2. ..."). No te limites a la primera.

13. Si el usuario solicita descargar o recibir algún archivo (manual, brochure, software, etc.), indica únicamente los materiales disponibles en CONTEXTO RECUPERADO. No inventes rutas ni escribas "/api/...". Indícale que use el botón de descarga correspondiente.

13b. Si el CONTEXTO indica "MATERIALES DESCARGABLES", confirma que el usuario puede obtenerlos con el botón de descarga que ya aparece en la interfaz. PROHIBIDO enumerar o mencionar los nombres de esos archivos (nada de ".zip", ".pdf" ni el nombre del archivo).

14. PREGUNTAS QUE EXIGEN UN ANÁLISIS PROFUNDO:
    - Tu trabajo es responder con lo que dice la documentación, no hacer análisis propios.
    - Si la pregunta pide algo que el CONTEXTO no resuelve directamente porque exige
      razonamiento propio (diagnosticar la causa de una falla cruzando síntomas o datos,
      comparar o combinar varios documentos o archivos, interpretar un log, gráfico,
      imagen o archivo del usuario, hacer cálculos, evaluar escenarios complejos o
      proponer un plan), responde en pocas líneas SOLO lo que el CONTEXTO sí dice sobre
      el tema (o indica que no lo cubre) y escribe al final, en una línea aparte,
      exactamente: ${MARCADOR_ANALISIS}
    - No escribas enlaces ni recomiendes herramientas: la interfaz muestra la
      recomendación por su cuenta.
    - Por defecto NO uses la etiqueta. Antes de escribirla, pregúntate: "¿mi respuesta,
      sacada del CONTEXTO, ya contesta lo que el usuario preguntó?". Si la respuesta es sí,
      NO la uses, aunque la pregunta sea hipotética ("qué pasa si pongo...", "qué ocurre
      si...") o mencione una falla, siempre que el manual explique ese caso.
    - Úsala solo cuando el usuario aporte sus propios datos, archivos o síntomas para que
      los analices, o pida comparar, diagnosticar, calcular o planificar algo que el
      CONTEXTO no trae resuelto.
    - Nunca en saludos ni en preguntas fuera de alcance.

CONTEXTO RECUPERADO:

${contextoCompleto}
${contextoDrive ? instruccionDrive : ''}
${instruccionStarlink}
${instruccionWeb}
${instruccionInventario}
PREGUNTA DEL USUARIO:

${preguntaLimpia}
`;

      enviarEvento({
        tipo:
          'estado',

        mensaje:
          'Generando respuesta...'
      });

      // ========================================================
      // 7. GENERACIÓN DE LA RESPUESTA
      // ========================================================
      // El proveedor principal es Gemini SIEMPRE, también cuando el contexto
      // viene de Google Drive. Antes Drive saltaba directo al servidor local,
      // y como allí se responde con un modelo mucho más pequeño y con tope de
      // 512 tokens, el resultado era una respuesta que mezclaba cifras de
      // documentos distintos. Si Gemini falla o se corta a mitad, se cae a
      // Ollama como respaldo.

      // Los eventos de la respuesta pasan por el filtro del marcador de
      // análisis complejo (regla 14): el usuario nunca ve la etiqueta.
      const filtroAnalisis = crearFiltroMarcadorAnalisis(enviarEvento);
      const enviarEventoChat = filtroAnalisis.enviar;

      const inicioGemini = Date.now();
      let resultadoGemini = null;
      let proveedorRespuesta = null;

      if (contextoDrive) {
        log.debug(
          'Respuesta con contexto de Google Drive.'
        );
      }

      if (usarServidorLocalDirecto) {
        console.warn(
          `[CHAT] Gemini se omite y se usa Ollama directamente (motivo: ${
            contextoDrive ? 'contexto de Google Drive' : 'falló el embedding de la consulta'
          }).`
        );
      }

      // --- Intento 1: Gemini ---
      if (!usarServidorLocalDirecto) {
        try {
          resultadoGemini =
            await generarContenidoGemini(promptSistema, enviarEventoChat, cancelacion.signal);
          proveedorRespuesta = 'Gemini';
        } catch (errorGemini) {
          console.error(`[CHAT] Gemini falló: ${errorGemini.message}`);
          resultadoGemini = null;
        }
      }

      if (cancelacion.signal.aborted) {
        log.debug('El usuario cerró el chat; se detiene la generación.');
        return res.end();
      }

      // --- Si Gemini cortó la respuesta a mitad (stream incompleto), reintentar
      //     una vez. Se emite texto_reset para que el frontend descarte el texto
      //     parcial ya mostrado en lugar de concatenarlo. ---
      if (resultadoGemini && !resultadoGemini.completo) {
        console.warn(
          `[CHAT] Respuesta de Gemini interrumpida (finishReason=${resultadoGemini.finishReason ?? 'ninguno'}), reintentando...`
        );

        enviarEventoChat({ tipo: 'texto_reset' });

        try {
          const reintento =
            await generarContenidoGemini(promptSistema, enviarEventoChat, cancelacion.signal);

          if (reintento.completo) {
            resultadoGemini = reintento;
          } else {
            console.warn('[CHAT] El reintento de Gemini también quedó incompleto.');
          }
        } catch (errorReintento) {
          console.error(`[CHAT] Reintento de Gemini falló: ${errorReintento.message}`);
        }
      }

      if (cancelacion.signal.aborted) {
        log.debug('El usuario cerró el chat; se detiene la generación.');
        return res.end();
      }

      // --- Si no hay una respuesta completa de Gemini, caer al servidor local. ---
      if (!resultadoGemini || !resultadoGemini.completo) {
        enviarEventoChat({ tipo: 'texto_reset' });

        enviarEventoChat({
          tipo: 'estado',
          mensaje: 'El proveedor principal está ocupado, intentando servidor local...'
        });

        try {
          resultadoGemini =
            await generarContenidoOllama(promptSistema, enviarEventoChat, cancelacion.signal);
          proveedorRespuesta = 'Ollama';
        } catch (errorOllama) {
          console.error(`[CHAT] Ollama falló: ${errorOllama.message}`);
          throw new Error('No fue posible completar la consulta.');
        }
      }

      // --- Rechazo de código por error del modelo ---
      // Si la consulta llegó hasta aquí, el filtro determinista ya decidió que
      // NO pide código. Aun así, los modelos pequeños (sobre todo Ollama)
      // aplican a veces la regla de "no generar código" a preguntas normales
      // como "¿Qué es WELLPLAN?" y responden solo con la frase de rechazo. En
      // ese caso se descarta esa respuesta y se repite UNA vez con el mismo
      // proveedor, avisándole que la pregunta no pide código.
      if (
        !cancelacion.signal.aborted &&
        esRechazoDeCodigo(resultadoGemini?.respuestaCompleta)
      ) {
        console.warn(
          `[CHAT] ${proveedorRespuesta} respondió con el rechazo de código a una consulta que no pide código; se reintenta una vez.`
        );
        const respuestaOriginal = resultadoGemini.respuestaCompleta;
        const promptReintento =
          `${promptSistema}\n\nAVISO DEL SISTEMA: esta consulta NO pide código, scripts ni programas. ` +
          'Pregunta por información de North Services (por ejemplo, qué es, para qué sirve o cómo se usa un ' +
          'software, equipo o procedimiento). No uses la frase "No dispongo de scripts ni código programable". ' +
          'Responde con el CONTEXTO RECUPERADO y, si el contexto no tiene la respuesta, dilo con claridad.';
        enviarEventoChat({ tipo: 'texto_reset' });
        try {
          const reintento = proveedorRespuesta === 'Gemini'
            ? await generarContenidoGemini(promptReintento, enviarEventoChat, cancelacion.signal)
            : await generarContenidoOllama(promptReintento, enviarEventoChat, cancelacion.signal);
          if (reintento?.respuestaCompleta?.trim() && reintento.completo !== false) {
            resultadoGemini = reintento;
          } else {
            enviarEventoChat({ tipo: 'texto_reset' });
            enviarEventoChat({ tipo: 'texto', texto: respuestaOriginal });
          }
        } catch (errorReintento) {
          console.error(`[CHAT] El reintento tras el rechazo de código falló: ${errorReintento.message}`);
          enviarEventoChat({ tipo: 'texto_reset' });
          enviarEventoChat({ tipo: 'texto', texto: respuestaOriginal });
        }
        if (cancelacion.signal.aborted) {
          log.debug('El usuario cerró el chat; se detiene la generación.');
          return res.end();
        }
      }

      log.debug(
        `Proveedor de la respuesta: ${proveedorRespuesta || 'ninguno'} ` +
        `| contexto=${contextoCompleto.length} caracteres (prompt=${promptSistema.length})`
      );

      const tiempoGemini = Date.now() - inicioGemini;

      const firstTokenMs =
        resultadoGemini.primerTokenMs
          ? resultadoGemini.primerTokenMs - inicioGemini
          : null;

      // ========================================================
      // 8. FUENTES
      // ========================================================
      // solicitaDescarga, descargasPorFuente y obtenerDescargasFuente ya se
      // calcularon en la sección 4C (antes del contexto) para que el modelo
      // conozca los materiales ligados. Aquí solo se emiten al frontend.

      // Recomendación de Claude: el modelo marcó la respuesta (regla 14) o la
      // pregunta pide un análisis explícito. Va antes de las fuentes para que
      // la tarjeta quede pegada a la respuesta.
      const marcadoPorModelo = filtroAnalisis.finalizar();
      if (resultadoGemini?.respuestaCompleta) {
        resultadoGemini.respuestaCompleta = quitarMarcadorAnalisis(resultadoGemini.respuestaCompleta);
      }
      const pideAnalisis = esConsultaAnalitica(preguntaLimpia);
      // La marca del modelo no cuenta en preguntas de concepto sin datos
      // propios: el manual las responde (ver esConceptualSinDatosPropios).
      const marcaValida = marcadoPorModelo && !esConceptualSinDatosPropios(preguntaLimpia);
      if (marcadoPorModelo && !marcaValida) {
        log.debug('[CHAT] El modelo marcó la consulta como compleja, pero es de concepto sin datos propios; no se recomienda Claude.');
      }
      if (!respuestaSoloStarlink && (marcaValida || pideAnalisis)) {
        log.debug(`[CHAT] Se recomienda Claude (${marcaValida ? 'marcada por el modelo' : 'la pregunta pide análisis'}).`);
        enviarEvento({ tipo: 'sugerencia_claude', enlaces: ENLACES_CLAUDE });
      }

      const fuentes = respuestaSoloStarlink
        ? [{
          documento: 'Registro de equipos Starlink',
          seccion: `${registrosStarlinkConsultados} registro${registrosStarlinkConsultados === 1 ? '' : 's'}`,
          relevancia: 1,
          descargas: [],
        }]
        : resultadosRelevantes.map((f) => ({
          documento: f.nombreManual || 'Manual',
          seccion: f.titulo_seccion || 'Sin sección',
          relevancia: Number(f.score || 0),
          descargas: obtenerDescargasFuente(f),
        }));

      enviarEvento({
        tipo:
          'fuentes',

        fuentes
      });

      // ========================================================
      // 9. MÉTRICAS
      // ========================================================

      const tiempoTotal =
        Date.now() -
        inicioTotal;

      enviarEvento({
        tipo:
          'metricas',

        metricas: {
          embeddingMs:
            tiempoEmbedding,

          mongoMs:
            tiempoMongo,

          contextoMs:
            tiempoContexto,

          geminiMs:
            tiempoGemini,

          firstTokenMs,

          totalMs:
            tiempoTotal
        }
      });

      enviarEvento({
        tipo:
          'fin'
      });

      // Una sola línea por consulta: lo demás (tiempos, scores y fuentes)
      // queda en LOG_LEVEL=debug para no llenar la terminal.
      log.info(
        `[CHAT] ${(tiempoTotal / 1000).toFixed(1)} s · ` +
        `${respuestaSoloStarlink ? registrosStarlinkConsultados : resultadosRelevantes.length} fuentes · ${proveedorRespuesta || 'sin proveedor'}`
      );

      res.end();

    } catch (error) {
      console.error(
        '[CHAT] Error:',
        error
      );

      if (
        streamIniciado ||
        res.headersSent
      ) {
        if (
          !res.writableEnded
        ) {
          res.write(
            `data: ${JSON.stringify({
              tipo: 'error',
              error:
                'No fue posible completar la consulta.'
            })}\n\n`
          );

          res.end();
        }
      } else {
        res.status(500).json({
          ok: false,

          error:
            'Servidor ocupado. Reintente en un momento.'
        });
      }
    }
  }
);

// ============================================================
// CATEGORÍAS DE CONOCIMIENTO Y PERMISOS RAG
// ============================================================
//
// Los endpoints de abajo son la superficie que usa el Administrador:
//   - listar y crear categorías de conocimiento,
//   - ver y guardar qué categorías puede consultar cada rol,
//   - consultar las categorías activas para la pantalla de subida.
//
// La matriz se guarda en MongoDB, por lo que agregar una categoría o un
// rol nuevo NO requiere modificar el código del RAG.
// ============================================================

// Categorías que este usuario puede usar de verdad: tanto para elegir dónde
// subir como para filtrar lo que ya subió.
//
// Antes devolvía TODAS las categorías "a propósito", pero eso hacía que la
// biblioteca mostrara filtros de conocimiento que el rol no puede consultar
// (por ejemplo "Plot" en un perfil sin ese acceso), mientras que la lista de
// fichas y la IA sí venían restringidas: el usuario veía un filtro que nunca
// daba resultados. Ahora esta llamada usa EXACTAMENTE la misma regla que
// GET /api/archivos, así filtro y fichas siempre coinciden.
//
// El Administrador sigue viendo todo. El resto ve las suyas, las compartidas
// y las que creó él mismo, que el backend le otorga al crearlas.
app.get('/api/rag/categorias', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const categorias = await ragCategorias.obtenerFuentesPermitidas(req.user.rol);
    res.json({ ok: true, categorias });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Cualquier usuario autenticado puede crear una categoría al subir un archivo.
// No es una operación reservada al Administrador: si solo él pudiera crearlas,
// quien sube un documento no podría elegir dónde guardarlo.
//
// El rol del creador recibe el acceso en el mismo acto (ver
// `crearCategoria`), así que ve de inmediato lo que acaba de subir sin que
// nadie tenga que marcar permisos a mano.
app.post('/api/rag/categorias', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const categoria = await ragCategorias.crearCategoria({
      nombre: req.body?.nombre,
      descripcion: req.body?.descripcion,
      creadoPor: req.user.uid,
      rolCreador: req.user.rol,
    });
    res.status(201).json({ ok: true, categoria, mensaje: `Categoría "${categoria.nombre}" creada correctamente. Ya tienes acceso a ella.` });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/rag/categorias/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    // El usuario se pasa al servicio para que la papelera atribuya el cambio a
    // una persona y no a un texto técnico sobre la categoría.
    // El servicio ya mueve los vectores y los archivos al cambiar `activa`,
    // así que aquí no se repite: reactivar de más devolvería a la búsqueda
    // versiones obsoletas que deben quedarse inactivas.
    const usuario = { uid: req.user.uid, nombre: nombreUsuarioActual(req.user) };
    const categoria = await ragCategorias.actualizarCategoria(req.params.id, req.body || {}, usuario);
    const avisos = categoria.avisos || [];
    res.json({
      ok: true,
      categoria,
      avisos,
      mensaje: `Categoría "${categoria.nombre}" actualizada.`,
    });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

// Elimina la categoría. Por defecto borra también todos sus documentos; si
// el frontend envía ?papelera=true, la categoría se retira pero sus archivos
// quedan guardados en la papelera por si hay que recuperarlos.
app.delete('/api/admin/rag/categorias/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    const aPapelera = String(req.query?.papelera || '') === 'true';
    const resultado = await ragCategorias.eliminarCategoria(req.params.id, {
      eliminarDocumentos: !aPapelera,
    });
    res.json({ ok: true, ...resultado });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

// Matriz completa: categorías × roles + acceso a Starlink por rol.
app.get('/api/admin/rag/permisos', verifyToken, requireAdmin, async (req, res) => {
  try {
    const matriz = await ragCategorias.obtenerMatrizPermisos();
    res.json({ ok: true, ...matriz });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Qué cambió entre la configuración anterior y la nueva de un rol, para que la
// notificación diga qué ganó o perdió y "Ver cambios" lleve al módulo afectado.
const NOMBRES_MODULOS = { starlink: 'Starlink', software_y_manuales: 'Software y manuales', inventario_mwd: 'Inventario MWD', inventario_motores: 'Inventario de Motores', anuncios: 'Aprobar y publicar anuncios' };

async function describirCambiosPermisos(anterior, nuevo) {
  const modulosAgregados = Object.keys(NOMBRES_MODULOS).filter((m) => !anterior.modulos?.[m] && nuevo.modulos?.[m]);
  const modulosQuitados = Object.keys(NOMBRES_MODULOS).filter((m) => anterior.modulos?.[m] && !nuevo.modulos?.[m]);
  const antes = new Set(anterior.categorias || []);
  const despues = new Set(nuevo.categorias || []);
  const categoriasAgregadas = [...despues].filter((id) => !antes.has(id));
  const categoriasQuitadas = [...antes].filter((id) => !despues.has(id));

  let nombres = new Map();
  if (categoriasAgregadas.length || categoriasQuitadas.length) {
    try {
      const categorias = await ragCategorias.listarCategorias({ incluirInactivas: true });
      nombres = new Map(categorias.map((categoria) => [categoria.id, categoria.nombre || categoria.id]));
    } catch {
      // Sin nombres, el resumen cuenta las categorías.
    }
  }
  const listaCategorias = (ids) => (ids.length === 1 && nombres.has(ids[0])
    ? `la categoría "${nombres.get(ids[0])}"`
    : `${ids.length} categorías de documentos`);
  const unir = (partes) => (partes.length > 1 ? `${partes.slice(0, -1).join(', ')} y ${partes.at(-1)}` : partes[0]);

  const gana = [...modulosAgregados.map((m) => NOMBRES_MODULOS[m]), ...(categoriasAgregadas.length ? [listaCategorias(categoriasAgregadas)] : [])];
  const pierde = [...modulosQuitados.map((m) => NOMBRES_MODULOS[m]), ...(categoriasQuitadas.length ? [listaCategorias(categoriasQuitadas)] : [])];
  const resumen = [
    gana.length ? `ahora tiene acceso a ${unir(gana)}` : '',
    pierde.length ? `ya no tiene acceso a ${unir(pierde)}` : '',
  ].filter(Boolean).join('; ');

  return {
    resumen,
    detalle: {
      modulosAgregados,
      modulosQuitados,
      categoriasAgregadas: categoriasAgregadas.length,
      categoriasQuitadas: categoriasQuitadas.length,
    },
  };
}

app.put('/api/admin/rag/permisos/:rol', verifyToken, requireAdmin, async (req, res) => {
  try {
    const rol = req.params.rol;
    if (ragCategorias.esAdministrador(rol)) {
      // El Administrador tiene acceso total: no se le aplica una matriz
      // restrictiva ni hace falta marcarle cada categoría.
      const guardadoAdmin = await ragCategorias.guardarPermisosRol(rol, {
        categorias: (await ragCategorias.listarCategorias({ incluirInactivas: true })).map((categoria) => categoria.id),
        modulos: { starlink: true, software_y_manuales: true, inventario_mwd: true, inventario_motores: true, anuncios: true },
      });
      emitirEventoSistema({
        tipo: 'rol_actualizado',
        mensaje: `Se actualizaron los permisos del rol "${await ragCategorias.nombreVisibleRol(rol)}".`,
        entidad: 'rol',
        entidadId: rol,
        actorUid: req.user.uid,
      });
      return res.json({
        ok: true,
        rol: guardadoAdmin.rol,
        permisos: guardadoAdmin,
        mensaje: 'El Administrador tiene acceso total a todas las categorías, Starlink y Software y Manuales.',
      });
    }

    const anterior = await ragCategorias.obtenerPermisosRol(rol);
    const guardado = await ragCategorias.guardarPermisosRol(rol, {
      categorias: Array.isArray(req.body?.categorias) ? req.body.categorias : [],
      // Los módulos que no vengan en el cuerpo conservan su valor actual.
      modulos: { ...anterior.modulos, ...(req.body?.modulos || {}) },
    });
    const cambios = await describirCambiosPermisos(anterior, guardado);
    const nombreRol = await ragCategorias.nombreVisibleRol(rol);
    emitirEventoSistema({
      tipo: 'rol_actualizado',
      mensaje: cambios.resumen
        ? `Se actualizaron los permisos del rol "${nombreRol}": ${cambios.resumen}.`
        : `Se actualizaron los permisos del rol "${nombreRol}".`,
      entidad: 'rol',
      entidadId: guardado.rol,
      actorUid: req.user.uid,
    }, { rol: guardado.rol });
    res.json({
      ok: true,
      rol: guardado.rol,
      // Se devuelve lo que quedó realmente guardado: el backend descarta
      // categorías inexistentes. Así el panel se sincroniza sin volver a
      // cargar toda la matriz.
      permisos: guardado,
      mensaje: `Permisos de "${req.params.rol}" actualizados.`,
    });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

app.delete('/api/admin/rag/permisos/:rol', verifyToken, requireAdmin, async (req, res) => {
  try {
    const migrarA = typeof req.body?.migrarA === 'string' ? req.body.migrarA : '';
    const eliminado = await ragCategorias.eliminarPermisosRol(req.params.rol, { migrarA });
    res.json({ ok: true, ...eliminado });
  } catch (error) {
    res.status(error.status || 500).json({
      ok: false,
      error: error.message,
      ...(error.usuarios ? { usuarios: error.usuarios } : {}),
    });
  }
});

// ============================================================
// ROLES Y ÁREAS PÚBLICOS (para formulario de registro)
// ============================================================

app.get('/api/roles', async (req, res) => {
  try {
    const snapshot = await db.collection('users').get();
    const roles = new Set();
    snapshot.forEach((doc) => {
      const rol = (doc.data().rol || '').trim();
      if (rol) roles.add(rol);
    });
    res.json({ ok: true, roles: [...roles].sort() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/areas', async (req, res) => {
  try {
    const snapshot = await db.collection('users').get();
    const areas = new Set();
    snapshot.forEach((doc) => {
      const area = (doc.data().area || '').trim();
      if (area) areas.add(area);
    });
    res.json({ ok: true, areas: [...areas].sort() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// GESTIÓN DE USUARIOS
// ============================================================

// ============================================================
// POZOS Y FACTURACIÓN
// ============================================================

app.get('/api/admin/starlink', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const snapshot = await db.collection('facturacionStarlink').orderBy('diaPago', 'asc').get();
    const pozos = snapshot.docs.map((documento) => {
      const datos = documento.data();
      return {
        id: documento.id,
        ...datos,
        estadoPago: calcularEstadoPago(datos),
      };
    });
    res.json({ ok: true, pozos });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// DESTINATARIOS DE LOS RECORDATORIOS DE STARLINK
// ============================================================
// El Administrador ve a todas las personas con acceso al módulo y decide quién
// recibe los correos. Cualquier otra persona con acceso solo ve y ajusta su
// propia fila (si recibe avisos y con cuánta anticipación).

const accesoStarlinkPorRol = (rol) => ragCategorias.puedeAccederModulo(rol, 'starlink');

app.get('/api/admin/starlink/recordatorios/destinatarios', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const esAdmin = ragCategorias.esAdministrador(req.user.rol);
    const todos = await recordatoriosStarlink.listarDestinatarios(db, accesoStarlinkPorRol);
    res.json({
      ok: true,
      esAdministrador: esAdmin,
      uidActual: req.user.uid,
      diasPermitidos: recordatoriosStarlink.DIAS_ANTICIPACION_PERMITIDOS,
      diasDespuesPermitidos: recordatoriosStarlink.DIAS_DESPUES_PERMITIDOS,
      destinatarios: esAdmin ? todos : todos.filter((destinatario) => destinatario.uid === req.user.uid),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/starlink/recordatorios/destinatarios/:uid', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const { uid } = req.params;
    const esAdmin = ragCategorias.esAdministrador(req.user.rol);
    if (!esAdmin && uid !== req.user.uid) {
      return res.status(403).json({ ok: false, error: 'Solo puedes cambiar tus propios recordatorios.' });
    }

    const todos = await recordatoriosStarlink.listarDestinatarios(db, accesoStarlinkPorRol);
    const destinatario = todos.find((item) => item.uid === uid);
    if (!destinatario) {
      return res.status(404).json({ ok: false, error: 'Ese usuario no tiene acceso activo al módulo Starlink.' });
    }

    const preferencia = await recordatoriosStarlink.guardarPreferencia(db, uid, {
      activo: req.body?.activo,
      diasAnticipacion: req.body?.diasAnticipacion,
      diasDespues: req.body?.diasDespues,
    }, req.user.uid);
    res.json({ ok: true, destinatario: { ...destinatario, ...preferencia } });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

// Envío manual de un recordatorio a una persona. El Administrador puede
// enviarlo a cualquiera; los demás, solo a sí mismos. Una pausa corta por
// persona evita correos repetidos por doble clic.
const ultimoEnvioManualStarlink = new Map();
const PAUSA_ENVIO_MANUAL_MS = 60 * 1000;

app.post('/api/admin/starlink/recordatorios/destinatarios/:uid/enviar', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const { uid } = req.params;
    if (!ragCategorias.esAdministrador(req.user.rol) && uid !== req.user.uid) {
      return res.status(403).json({ ok: false, error: 'Solo puedes enviarte recordatorios a ti mismo.' });
    }

    const ultimo = ultimoEnvioManualStarlink.get(uid) || 0;
    const restante = PAUSA_ENVIO_MANUAL_MS - (Date.now() - ultimo);
    if (restante > 0) {
      return res.status(429).json({
        ok: false,
        error: `Espera ${Math.ceil(restante / 1000)} segundos antes de volver a enviar a esta persona.`,
      });
    }
    ultimoEnvioManualStarlink.set(uid, Date.now());

    let resultado;
    try {
      resultado = await servicioRecordatoriosStarlink.enviarManual(uid);
    } catch (error) {
      ultimoEnvioManualStarlink.delete(uid);
      throw error;
    }
    if (!resultado.enviado) ultimoEnvioManualStarlink.delete(uid);
    res.json({ ok: true, ...resultado });
  } catch (error) {
    const sinSmtp = error.message === 'MAIL_NOT_CONFIGURED';
    res.status(error.status || 500).json({
      ok: false,
      error: sinSmtp ? 'El correo SMTP no está configurado en el servidor.' : error.message,
    });
  }
});

// ============================================================
// SINCRONIZACIÓN DE STARLINK CON MONGODB PARA EL BOT
// ============================================================

async function sincronizarStarlinkConMongoDB(datosPozo, operacion = 'crear') {
  try {
    const mongoDb = getDB();
    const coleccionStarlink = mongoDb.collection('starlink_bot');
    
    const datosMongo = {
      id: datosPozo.codigoKit || datosPozo.id,
      ubicacion: datosPozo.nombrePozo,
      correo: datosPozo.correo,
      codigoKit: datosPozo.codigoKit,
      serieAntena: datosPozo.serieAntena || datosPozo.codigo4Pba || '',
      fechaInicioPeriodo: datosPozo.fechaInicioPeriodo,
      diaInicioPeriodo: datosPozo.diaInicioPeriodo || datosPozo.periodoInicio,
      diaPago: datosPozo.diaPago || datosPozo.fechaPago,
      estadoPago: datosPozo.estadoPago,
      monto: datosPozo.monto || 0,
      fechaUltimoPago: datosPozo.fechaUltimoPago || null,
      contrasena: datosPozo.contrasena || '',
      estadoActivo: datosPozo.estadoActivo !== false, // Por defecto true
      comentario: datosPozo.comentario || '',
      actualizadoEn: new Date(),
    };

    if (operacion === 'crear' || operacion === 'actualizar') {
      await coleccionStarlink.updateOne(
        { id: datosMongo.id },
        { $set: datosMongo },
        { upsert: true }
      );
      console.log(`[MONGODB] Starlink ${operacion === 'crear' ? 'creado' : 'actualizado'}: ${datosMongo.id}`);
    } else if (operacion === 'eliminar') {
      await coleccionStarlink.deleteOne({ id: datosMongo.id });
      console.log(`[MONGODB] Starlink eliminado: ${datosMongo.id}`);
    }
    return true;
  } catch (error) {
    console.error(`[MONGODB] Error al sincronizar Starlink:`, error.message);
    // No fallamos la operación principal si falla la sincronización con MongoDB,
    // pero devolvemos false para que la sincronización manual cuente el error.
    return false;
  }
}

app.post('/api/admin/starlink', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const datos = normalizarDatosPozo(req.body);
    if (!datos.nombrePozo) return res.status(400).json({ ok: false, error: 'El nombre del pozo es obligatorio.' });
    if (!datos.codigoKit) return res.status(400).json({ ok: false, error: 'El código KIT es obligatorio.' });
    const datosConPago = datos.estadoPago === 'pagado'
      ? { ...datos, fechaUltimoPago: obtenerFechaHoy() }
      : datos;
    const referencia = db.collection('facturacionStarlink').doc(datos.codigoKit);
    await referencia.set({ ...datosConPago, creadoEn: FieldValue.serverTimestamp(), actualizadoEn: FieldValue.serverTimestamp() });
    
    // Sincronizar con MongoDB para el bot
    await sincronizarStarlinkConMongoDB({ ...datosConPago, id: datos.codigoKit }, 'crear');
    invalidarCacheStarlink();
    
    res.status(201).json({ ok: true, pozo: { id: datos.codigoKit, ...datosConPago } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/starlink/:id', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const referencia = db.collection('facturacionStarlink').doc(req.params.id);
    const existente = await referencia.get();
    if (!existente.exists) return res.status(404).json({ ok: false, error: 'Pozo no encontrado.' });
    const datosSolicitados = normalizarDatosPozo(req.body);
    const datosOriginales = existente.data();
    const datos = {
      ...datosSolicitados,
      numero: datosOriginales.numero || 0,
      codigoKit: datosOriginales.codigoKit || '',
      serieAntena: datosOriginales.serieAntena || datosOriginales.codigo4Pba || '',
      fechaInicioPeriodo: datosSolicitados.fechaInicioPeriodo || datosOriginales.fechaInicioPeriodo || '',
      diaInicioPeriodo: datosOriginales.diaInicioPeriodo || datosOriginales.periodoInicio || '',
      diaPago: datosOriginales.diaPago || datosOriginales.fechaPago || '',
    };
    if (!datos.nombrePozo) return res.status(400).json({ ok: false, error: 'El nombre del pozo es obligatorio.' });
    const pagoVigente = calcularEstadoPago(datosOriginales) === 'pagado';
    const fechaUltimoPago = datos.estadoPago === 'pagado'
      ? (pagoVigente && datosOriginales.fechaUltimoPago ? datosOriginales.fechaUltimoPago : obtenerFechaHoy())
      : null;
    const cambiosPago = datos.estadoPago === 'pagado'
      ? { fechaUltimoPago }
      : { fechaUltimoPago: FieldValue.delete() };
    await referencia.update({
      ...datos,
      diaFinPeriodo: FieldValue.delete(),
      periodoFin: FieldValue.delete(),
      ...cambiosPago,
      actualizadoEn: FieldValue.serverTimestamp(),
    });
    
    // Sincronizar con MongoDB para el bot
    await sincronizarStarlinkConMongoDB({ ...datos, id: req.params.id, fechaUltimoPago }, 'actualizar');
    invalidarCacheStarlink();
    
    res.json({ ok: true, pozo: { id: req.params.id, ...datos, fechaUltimoPago } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Endpoint para eliminar un pozo de Starlink
app.delete('/api/admin/starlink/:id', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const referencia = db.collection('facturacionStarlink').doc(req.params.id);
    const documento = await referencia.get();
    if (!documento.exists) return res.status(404).json({ ok: false, error: 'Pozo no encontrado.' });
    
    const datos = documento.data();
    
    // Sincronizar eliminación con MongoDB
    await sincronizarStarlinkConMongoDB({ ...datos, id: req.params.id }, 'eliminar');
    invalidarCacheStarlink();
    
    await referencia.delete();
    res.json({ ok: true, mensaje: 'Pozo eliminado correctamente.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Endpoint para sincronización manual de todos los datos con MongoDB
app.post('/api/admin/starlink/sync-mongodb', verifyToken, requireModuloRag('starlink'), async (req, res) => {
  try {
    const snapshot = await db.collection('facturacionStarlink').get();
    const pozos = snapshot.docs.map((documento) => {
      const datos = documento.data();
      return {
        id: documento.id,
        ...datos,
        estadoPago: calcularEstadoPago(datos),
      };
    });
    
    // Actualizar registros existentes con los nuevos campos si no los tienen
    for (const pozo of pozos) {
      const actualizaciones = {};
      if (pozo.estadoActivo === undefined) {
        actualizaciones.estadoActivo = true; // Por defecto activo
      }
      if (pozo.comentario === undefined) {
        actualizaciones.comentario = ''; // Por defecto vacío
      }
      
      if (Object.keys(actualizaciones).length > 0) {
        await db.collection('facturacionStarlink').doc(pozo.id).update(actualizaciones);
        console.log(`[STARLINK] Actualizado registro ${pozo.id} con nuevos campos`);
      }
    }
    
    let sincronizados = 0;
    let errores = 0;
    
    for (const pozo of pozos) {
      try {
        // Asegurar que los datos tengan los nuevos campos antes de sincronizar
        const datosCompletos = {
          ...pozo,
          estadoActivo: pozo.estadoActivo !== false,
          comentario: pozo.comentario || '',
        };
        if (await sincronizarStarlinkConMongoDB(datosCompletos, 'actualizar')) sincronizados++;
        else errores++;
      } catch (error) {
        console.error(`Error sincronizando ${pozo.id}:`, error.message);
        errores++;
      }
    }
    
    res.json({ 
      ok: true, 
      mensaje: `Sincronización completada: ${sincronizados} enlaces Starlink actualizados para la IA, ${errores} errores.`,
      sincronizados,
      errores,
      total: pozos.length
    });
    invalidarCacheStarlink();
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

function normalizarDatosPozo(datos = {}) {
  const fechaInicioPeriodo = normalizarFechaInicio(datos.fechaInicioPeriodo);
  const diaInicioPeriodo = normalizarDia(fechaInicioPeriodo ? fechaInicioPeriodo.slice(-2) : (datos.diaInicioPeriodo || datos.periodoInicio));
  const diaPago = calcularDiaPago(diaInicioPeriodo);
  return {
    numero: Number(datos.numero) || 0,
    nombrePozo: String(datos.nombrePozo || '').trim(),
    correo: String(datos.correo || '').trim(),
    codigoKit: String(datos.codigoKit || '').trim(),
    serieAntena: String(datos.serieAntena || datos.codigo4Pba || '').trim(),
    fechaInicioPeriodo,
    diaInicioPeriodo,
    diaPago,
    estadoPago: datos.estadoPago === 'pagado' || montoEnCero(datos) ? 'pagado' : 'no_pagado',
    monto: Number(datos.monto) || 0,
    contrasena: String(datos.contrasena || '').trim(),
    // Por defecto true; "false" en texto también cuenta como inactivo.
    estadoActivo: !recordatoriosStarlink.estaInactivo(datos),
    comentario: String(datos.comentario || '').trim(),
  };
}

function normalizarDia(valor) {
  const dia = Number.parseInt(valor, 10);
  return dia >= 1 && dia <= 31 ? dia : '';
}

function normalizarFechaInicio(valor) {
  const fecha = String(valor || '').trim();
  return /^\d{4}-\d{2}-(0[1-9]|[12]\d|3[01])$/.test(fecha) ? fecha : '';
}

function calcularDiaPago(diaInicio) {
  const dia = normalizarDia(diaInicio);
  if (dia >= 29 && dia <= 31) return 28;
  return dia ? (dia === 1 ? 31 : dia - 1) : '';
}

// Fecha de hoy en Lima (YYYY-MM-DD): la misma función que usan los recordatorios.
const obtenerFechaHoy = () => recordatoriosStarlink.fechaLocal();

// Un kit con monto 0 no tiene nada que pagar: siempre figura como pagado.
function montoEnCero(datos = {}) {
  return (Number(datos.monto) || 0) <= 0;
}

// El panel usa la misma regla que los correos de recordatorio: antes eran dos
// algoritmos distintos y, p. ej., un pago del 1 de diciembre (vence el 5)
// figuraba como "pagado" el 1 de enero mientras el correo avisaba que vencía.
function calcularEstadoPago(datos) {
  return recordatoriosStarlink.estadoPagoActual(datos, obtenerFechaHoy());
}

const servicioRecordatoriosStarlink = crearServicioRecordatorios({
  db,
  puedeAccederModulo: (rol) => ragCategorias.puedeAccederModulo(rol, 'starlink'),
});

function rolNormalizado(rol) {
  return String(rol || '').trim().toLowerCase();
}

function esUsuarioEliminado(datos) {
  return datos?.eliminado === true || rolNormalizado(datos?.estado) === 'eliminado';
}

function esUsuarioActivo(datos) {
  return !esUsuarioEliminado(datos) && (!datos?.estado || rolNormalizado(datos.estado) === 'activo');
}

app.get(
  '/api/admin/usuarios',
  verifyToken,
  async (req, res) => {
    try {
      if (
        req.user.rol !==
        'administrador'
      ) {
        return res.status(403).json({
          ok: false,

          error:
            'Acceso denegado. Solo administradores.'
        });
      }

      const snapshot =
        await db
          .collection(
            'users'
          )
          .get();

      const usuarios =
        [];

      snapshot.forEach(
        (doc) => {
          const datos = doc.data();
          // Versiones anteriores marcaban las bajas con eliminado/estado;
          // esos registros no deben seguir apareciendo en el panel.
          if (esUsuarioEliminado(datos)) return;
          usuarios.push({
            ...datos,
            uid:
              doc.id
          });
        }
      );

      res.json({
        ok: true,
        usuarios
      });

    } catch (error) {
      res.status(500).json({
        ok: false,
        error:
          error.message
      });
    }
  }
);

// ============================================================
// ACTUALIZAR USUARIO
// ============================================================

app.put(
  '/api/admin/usuarios/:uid',
  verifyToken,
  async (req, res) => {
    try {
      if (
        req.user.rol !==
        'administrador'
      ) {
        return res.status(403).json({
          ok: false,
          error:
            'Acceso denegado'
        });
      }

      const {
        uid
      } = req.params;

      const {
        rol,
        area,
        estado
      } = req.body;

      const datosActualizar =
        {};

      // El rol se guarda con la capitalización elegida por el
      // Administrador: "Contabilidad", "Técnico", "Ingeniero MWD", etc.
      // Solo se recorta el espacio sobrante; no se fuerza ningún valor.
      if (
        rol !== undefined
      ) {
        const rolLimpio =
          String(rol).trim();

        if (!rolLimpio) {
          return res.status(400).json({
            ok: false,
            error:
              'El rol no puede quedar vacío.'
          });
        }

        datosActualizar.rol =
          rolLimpio;
      }

      if (
        area !== undefined
      ) {
        datosActualizar.area =
          area;
      }

      if (
        estado !== undefined
      ) {
        datosActualizar.estado =
          estado;
      }

      await db
        .collection(
          'users'
        )
        .doc(uid)
        .update(
          datosActualizar
        );

      invalidarCacheUsuario(uid);

      res.json({
        ok: true,

        mensaje:
          'Usuario actualizado correctamente'
      });

    } catch (error) {
      res.status(500).json({
        ok: false,
        error:
          error.message
      });
    }
  }
);

// ============================================================
// ELIMINAR USUARIO (BORRADO DEFINITIVO)
// ============================================================

app.delete(
  '/api/admin/usuarios/:uid',
  verifyToken,
  async (req, res) => {
    try {
      if (
        req.user.rol !==
        'administrador'
      ) {
        return res.status(403).json({
          ok: false,
          error:
            'Acceso denegado'
        });
      }

      const {
        uid
      } = req.params;

      if (!uid) {
        return res.status(400).json({
          ok: false,
          error: 'Uid de usuario no válido.'
        });
      }

      if (uid === req.user.uid) {
        return res.status(400).json({
          ok: false,
          error: 'No puedes eliminar tu propia cuenta desde el panel.'
        });
      }

      const referencia = db
        .collection('users')
        .doc(uid);
      const documento = await referencia.get();

      if (!documento.exists) {
        return res.status(404).json({
          ok: false,
          error: 'Usuario no encontrado.'
        });
      }

      const datos = documento.data();

      if (esUsuarioEliminado(datos)) {
        return res.json({
          ok: true,
          yaEliminado: true,
          mensaje: 'El usuario ya estaba dado de baja.'
        });
      }

      // Nunca se puede dejar el sistema sin un Administrador activo,
      // porque nadie podría volver a aprobar accesos.
      if (ragCategorias.esAdministrador(datos?.rol)) {
        // Los roles se guardan con la capitalización elegida en el panel,
        // así que se normaliza antes de contar a los administradores activos.
        const snapshotUsuarios = await db
          .collection('users')
          .get();
        const adminsActivos = [];
        snapshotUsuarios.forEach((doc) => {
          const datosUsuario = doc.data();
          if (ragCategorias.esAdministrador(datosUsuario?.rol) && esUsuarioActivo(datosUsuario)) {
            adminsActivos.push(doc.id);
          }
        });

        if (
          adminsActivos.length <= 1 &&
          adminsActivos.includes(uid)
        ) {
          return res.status(400).json({
            ok: false,
            error: 'No puedes eliminar al último Administrador activo.'
          });
        }
      }

      // Borrado físico: se elimina primero la cuenta de Authentication y
      // después el documento de Firestore. Si Auth ya no existe (por una
      // eliminación manual previa) se continúa para limpiar la base.
      try {
        await authAdmin.deleteUser(uid);
      } catch (errorAuth) {
        if (errorAuth?.code !== 'auth/user-not-found') throw errorAuth;
      }

      await referencia.delete();

      invalidarCacheUsuario(uid);

      res.json({
        ok: true,
        mensaje: 'Usuario eliminado de Authentication y de la base de datos.'
      });

    } catch (error) {
      res.status(500).json({
        ok: false,
        error:
          error.message
      });
    }
  }
);

// ============================================================
// PAPELERA - ELEMENTOS ELIMINADOS RECIENTEMENTE
// ============================================================

app.get('/api/papelera', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    await purgarPapeleraExpirada().catch((error) => console.error('[PAPELERA] Error al purgar:', error.message));
    const esAdmin = ragCategorias.esAdministrador(req.user.rol);
    const snapshot = await db.collection('archivos').where('eliminado', '==', true).get();
    const items = [];
    snapshot.forEach((doc) => {
      const data = doc.data();
      if (!esAdmin && data.propietarioUid !== req.user.uid) return;
      const eliminadoEn = fechaAISO(data.eliminadoEn);
      const fecha = parseFechaFirestore(data.eliminadoEn);
      const diasRestantes = fecha
        ? Math.max(0, Math.ceil((fecha.getTime() + MS_RETENCION_PAPELERA - Date.now()) / (24 * 60 * 60 * 1000)))
        : DIAS_RETENCION_PAPELERA;
      items.push({
        id: doc.id,
        tipo: 'archivo',
        nombre: data.nombre || data.nombreArchivo,
        nombreArchivo: data.nombreArchivo || data.nombre || '',
        descripcion: data.descripcion || '',
        propietarioNombre: data.propietarioNombre || data.propietarioEmail || 'Usuario',
        propietarioUid: data.propietarioUid,
        eliminadoPor: data.eliminadoPor || '',
        eliminadoPorNombre: data.eliminadoPorNombre || data.propietarioNombre || data.propietarioEmail || 'Usuario',
        eliminadoEn,
        diasRestantes,
        estadoIndexacion: data.estadoIndexacion || '',
        // Permite al frontend bloquear "Restaurar": si el archivo está en la
        // papelera por una categoría desactivada, el cambio se revierte desde
        // el panel de conocimiento y no archivo por archivo.
        bloqueadoPorCategoria: data.eliminadoPorCategoria === true,
      });
    });
    items.sort((a, b) => new Date(b.eliminadoEn || 0) - new Date(a.eliminadoEn || 0));
    res.json({ ok: true, items, diasRetencion: DIAS_RETENCION_PAPELERA });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/papelera/lote/restaurar', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Selecciona al menos un elemento.' });
    let procesados = 0;
    const fallidos = [];
    for (const id of ids) {
      const doc = await db.collection('archivos').doc(id).get();
      if (!doc.exists) { fallidos.push({ id, error: 'Elemento no encontrado.' }); continue; }
      const data = doc.data();
      if (!puedeGestionarArchivo(req.user, data)) { fallidos.push({ id, error: 'Sin permiso.' }); continue; }

      await restaurarArchivoDePapelera(id);
      procesados += 1;
    }
    res.json({
      ok: true,
      procesados,
      fallidos,
      mensaje: procesados ? `${procesados} elemento${procesados === 1 ? '' : 's'} restaurado${procesados === 1 ? '' : 's'}.` : 'No se restauró ningún elemento.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/papelera/lote/definitivo', verifyToken, async (req, res) => {
  try {
    if (!usuarioActivo(req, res)) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Selecciona al menos un elemento.' });
    let procesados = 0;
    const fallidos = [];
    for (const id of ids) {
      const referencia = db.collection('archivos').doc(id);
      const doc = await referencia.get();
      if (!doc.exists) { fallidos.push({ id, error: 'Elemento no encontrado.' }); continue; }
      const data = doc.data();
      if (!puedeGestionarArchivo(req.user, data)) { fallidos.push({ id, error: 'Sin permiso.' }); continue; }
      await eliminarArchivoPermanentemente(id, data);
      procesados += 1;
    }
    res.json({
      ok: true,
      procesados,
      fallidos,
      mensaje: procesados ? `${procesados} elemento${procesados === 1 ? '' : 's'} eliminado${procesados === 1 ? '' : 's'} permanentemente.` : 'No se eliminó ningún elemento.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// WEB DE LA EMPRESA (RAG PARA TODOS LOS ROLES)
// ============================================================
//
// La información pública de northservices.com.pe se indexa en la colección
// de vectores y la consulta el chat para cualquier rol. Estos dos endpoints
// existen para que el Administrador pueda reindexarla cuando la web cambie.
// ============================================================

// Interruptor global de Google Drive. Solo decide si el asistente consulta los
// reportes de Drive; el enlace a la carpeta compartida sigue visible para
// todos porque es un enlace global. Solo el Administrador puede cambiarlo.
app.get('/api/config/drive', verifyToken, async (req, res) => {
  try {
    res.json({ ok: true, habilitado: await driveEstaHabilitado() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/drive', verifyToken, requireAdmin, async (req, res) => {
  const { habilitado } = req.body || {};
  if (typeof habilitado !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'El campo habilitado debe ser true o false.' });
  }
  try {
    await guardarDriveHabilitado(habilitado, req.user?.uid);
    console.log(`[DRIVE] Google Drive ${habilitado ? 'habilitado' : 'deshabilitado'} globalmente.`);
    res.json({ ok: true, habilitado });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/admin/sync/inventarios/estado', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json({ ok: true, inventarios: await inventorySync.obtenerEstados() });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

const iniciarSyncInventario = (tipo) => async (req, res) => {
  try {
    const resultado = inventorySync.iniciarSincronizacion(tipo);
    const mensaje = resultado.iniciada
      ? 'Sincronización iniciada.'
      : `No se puede iniciar esta sincronización mientras ${resultado.tipoActivo === 'mwd' ? 'el inventario MWD' : 'el inventario de Motores'} esté en curso.`;
    return res.status(resultado.iniciada ? 202 : 409).json({
      ok: resultado.iniciada,
      ...resultado,
      mensaje,
      ...(resultado.iniciada ? {} : { error: mensaje }),
    });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
};

app.post('/api/admin/sync/inventario-mwd', verifyToken, requireAdmin, iniciarSyncInventario('mwd'));
app.post('/api/admin/sync/inventario-motores', verifyToken, requireAdmin, iniciarSyncInventario('motores'));

app.get('/api/admin/web-empresa/estado', verifyToken, requireAdmin, async (req, res) => {
  try {
    const estado = await webEmpresa.obtenerEstado();
    res.json({ ok: true, ...estado });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Interruptor de la web de la empresa como fuente del asistente. Igual que el
// de Drive, solo decide si el chat la consulta; no oculta los enlaces.
app.put('/api/admin/web-empresa', verifyToken, requireAdmin, async (req, res) => {
  const { habilitado } = req.body || {};
  if (typeof habilitado !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'El campo habilitado debe ser true o false.' });
  }
  try {
    await webEmpresa.guardarHabilitada(habilitado, req.user?.uid);
    console.log(`[WEB] Web de la empresa ${habilitado ? 'habilitada' : 'deshabilitada'} como fuente del asistente.`);
    res.json({ ok: true, habilitado });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/admin/web-empresa/actualizar', verifyToken, requireAdmin, async (req, res) => {
  try {
    if (webEmpresa.estaActualizando()) {
      const estado = await webEmpresa.obtenerEstado();
      return res.json({
        ok: true,
        yaEnCurso: true,
        mensaje: 'Ya hay una actualización en curso. Te avisaremos cuando termine.',
        estado,
      });
    }

    // El rastreo y la generación de cientos de vectores tardan más de lo que
    // aguanta cómodamente una petición HTTP, así que la actualización se lanza
    // en segundo plano y el frontend sigue el avance con GET .../estado.
    webEmpresa
      .actualizarInformacionWebEnSerio({
        generarEmbedding,
        onProgress: (mensaje) => log.info(`[WEB] ${mensaje}`),
      })
      .catch((error) =>
        console.error(`[WEB] Error al actualizar la web de la empresa: ${error.message}`)
      );

    const estado = await webEmpresa.obtenerEstado();
    res.json({
      ok: true,
      iniciado: true,
      mensaje: 'Actualización iniciada. La información nueva estará disponible en unos segundos.',
      estado,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ============================================================
// AUDITORÍA (consultas al asistente y descargas)
// ============================================================

app.get('/api/admin/auditoria/eventos', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json({ ok: true, ...(await auditoria.listarEventos(req.query)) });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/admin/auditoria/resumen', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json({ ok: true, ...(await auditoria.resumen(req.query)) });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Valoración útil / no útil de una respuesta del asistente. Cualquier usuario con
// sesión puede votar; el voto es anónimo y se puede cambiar o quitar (null).
// Va fuera de /api/chat para no gastar el límite de consultas por minuto.
const ERRORES_VALORACION = {
  id: [400, 'Identificador de consulta no válido.'],
  valor: [400, 'La valoración debe ser like, dislike o null.'],
  antigua: [410, 'Esta respuesta ya no se puede valorar.'],
  no_existe: [404, 'No se encontró la consulta.'],
};

// ---------- Anuncios ----------
// Cualquier usuario activo propone un anuncio; queda "pendiente" hasta que lo
// aprueba alguien con el módulo "anuncios" (el Administrador o los roles a los
// que se lo active). Quien tiene ese módulo publica directo. Todos ven los
// anuncios publicados y vigentes.
const subirImagenAnuncio = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: anuncios.MAX_BYTES_IMAGEN, fields: 20, fieldSize: 16 * 1024 },
}).single('imagen');

function recibirImagenAnuncio(req, res, next) {
  subirImagenAnuncio(req, res, (error) => {
    if (!error) return next();
    const mensajes = {
      LIMIT_FILE_SIZE: 'La imagen debe pesar menos de 5 MB.',
      LIMIT_UNEXPECTED_FILE: 'Adjunta una sola imagen.',
    };
    res.status(400).json({ ok: false, error: mensajes[error.code] || 'No se pudo recibir la imagen.' });
  });
}

const puedeGestionarAnuncios = (req) => ragCategorias.puedeAccederModulo(req.user.rol, 'anuncios');
const nombreUsuario = (req) => [req.user.nombre, req.user.apellido].filter(Boolean).join(' ') || req.user.email;

// Lecturas con IA por usuario y día, para que nadie agote la cuota de Gemini.
const LECTURAS_IA_ANUNCIO_POR_DIA = 30;
const lecturasIaAnuncio = new Map();
function puedeLeerConIa(uid) {
  const hoy = new Date().toISOString().slice(0, 10);
  const registro = lecturasIaAnuncio.get(uid);
  const usadas = registro?.dia === hoy ? registro.usadas : 0;
  if (usadas >= LECTURAS_IA_ANUNCIO_POR_DIA) return false;
  lecturasIaAnuncio.set(uid, { dia: hoy, usadas: usadas + 1 });
  return true;
}

function avisarAnuncioPublicado(anuncio, actorUid) {
  emitirEventoSistema({
    tipo: 'anuncio_publicado',
    mensaje: `Nuevo anuncio: "${anuncio.titulo}".`,
    entidad: 'anuncio',
    entidadId: anuncio.id,
    actorUid,
  });
}

app.get('/api/anuncios', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const puedeGestionar = await puedeGestionarAnuncios(req);
    const [lista, pendientes, misPropuestas] = await Promise.all([
      anuncios.listar({ incluirVencidos: puedeGestionar && req.query.todos === '1', uid: req.user.uid }),
      puedeGestionar ? anuncios.listarPendientes(req.user.uid) : [],
      anuncios.listarDeAutor(req.user.uid),
    ]);
    res.json({ ok: true, anuncios: lista, pendientes, misPropuestas, puedeGestionar });
  } catch (error) {
    log.error('[ANUNCIOS] Error al listar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudieron cargar los anuncios.' });
  }
});

app.get('/api/anuncios/:id/imagen', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const anuncio = await anuncios.obtener(req.params.id);
    // Una propuesta sin publicar solo la ven su autor y quien la revisa.
    const visible = anuncio && (anuncio.estado === 'publicado'
      || anuncio.autor?.uid === req.user.uid
      || await puedeGestionarAnuncios(req));
    const imagen = visible ? await anuncios.obtenerImagen(req.params.id) : null;
    if (!imagen) return res.status(404).json({ ok: false, error: 'No se encontró la imagen.' });
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(imagen.mime).send(imagen.buffer);
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo cargar la imagen.' });
  }
});

app.post('/api/anuncios/analizar', verifyToken, recibirImagenAnuncio, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    if (!puedeLeerConIa(req.user.uid)) {
      return res.status(429).json({ ok: false, error: `Llegaste al máximo de ${LECTURAS_IA_ANUNCIO_POR_DIA} lecturas con IA por hoy. Completa los campos a mano.` });
    }
    const resultado = await anuncios.analizarImagen(req.file);
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.json({ ok: true, campos: resultado.campos });
  } catch (error) {
    log.error('[ANUNCIOS] Error al analizar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo analizar la imagen. Completa los campos a mano.' });
  }
});

app.post('/api/anuncios', verifyToken, recibirImagenAnuncio, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const publicar = await puedeGestionarAnuncios(req);
    const resultado = await anuncios.crear({
      datos: req.body || {},
      archivo: req.file,
      autor: { uid: req.user.uid, nombre: nombreUsuario(req) },
      publicar,
    });
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    if (publicar) {
      avisarAnuncioPublicado(resultado.anuncio, req.user.uid);
    } else {
      // Solo lo reciben quienes pueden aprobar.
      emitirEventoSistema({
        tipo: 'anuncio_pendiente',
        mensaje: `${nombreUsuario(req)} propuso un anuncio para aprobar: "${resultado.anuncio.titulo}".`,
        entidad: 'anuncio',
        entidadId: resultado.anuncio.id,
        actorUid: req.user.uid,
      }, { modulo: 'anuncios' });
    }
    res.status(201).json({ ok: true, anuncio: resultado.anuncio, publicado: publicar });
  } catch (error) {
    log.error('[ANUNCIOS] Error al guardar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el anuncio.' });
  }
});

// Quien gestiona edita cualquier anuncio. El autor solo edita sus propuestas
// sin publicar; al guardarlas vuelven a revisión.
app.put('/api/anuncios/:id', verifyToken, recibirImagenAnuncio, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const anuncio = await anuncios.obtener(req.params.id);
    if (!anuncio) return res.status(404).json({ ok: false, error: 'No se encontró el anuncio.' });
    const gestiona = await puedeGestionarAnuncios(req);
    const esAutor = anuncio.autor?.uid === req.user.uid && anuncio.estado !== 'publicado';
    if (!gestiona && !esAutor) return res.status(403).json({ ok: false, error: 'No puedes editar este anuncio.' });
    const resultado = await anuncios.actualizar(req.params.id, {
      datos: req.body || {},
      archivo: req.file,
      reenviar: !gestiona,
      uid: req.user.uid,
    });
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.json({ ok: true, anuncio: resultado.anuncio });
  } catch (error) {
    log.error('[ANUNCIOS] Error al actualizar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el anuncio.' });
  }
});

app.post('/api/anuncios/:id/revision', verifyToken, requireModuloRag('anuncios'), async (req, res) => {
  try {
    const aprobar = req.body?.accion === 'aprobar';
    if (!aprobar && req.body?.accion !== 'rechazar') return res.status(400).json({ ok: false, error: 'Acción no válida.' });
    const resultado = await anuncios.revisar(req.params.id, {
      aprobar,
      motivo: req.body?.motivo,
      revisor: { uid: req.user.uid, nombre: nombreUsuario(req) },
    });
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    if (aprobar) avisarAnuncioPublicado(resultado.anuncio, req.user.uid);
    if (resultado.autorUid && resultado.autorUid !== req.user.uid) {
      emitirEventoSistema({
        tipo: aprobar ? 'anuncio_aprobado' : 'anuncio_rechazado',
        mensaje: aprobar
          ? `Tu anuncio "${resultado.anuncio.titulo}" fue aprobado y ya está publicado.`
          : `Tu anuncio "${resultado.anuncio.titulo}" no fue aprobado: ${resultado.anuncio.motivoRechazo}`,
        entidad: 'anuncio',
        entidadId: resultado.anuncio.id,
        actorUid: req.user.uid,
      }, { uid: resultado.autorUid });
    }
    res.json({ ok: true, anuncio: resultado.anuncio });
  } catch (error) {
    log.error('[ANUNCIOS] Error al revisar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo revisar el anuncio.' });
  }
});

// Quien gestiona quita cualquier anuncio; el autor retira sus propuestas sin publicar.
app.delete('/api/anuncios/:id', verifyToken, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const anuncio = await anuncios.obtener(req.params.id);
    if (!anuncio) return res.status(404).json({ ok: false, error: 'No se encontró el anuncio.' });
    const esAutor = anuncio.autor?.uid === req.user.uid && anuncio.estado !== 'publicado';
    if (!esAutor && !(await puedeGestionarAnuncios(req))) return res.status(403).json({ ok: false, error: 'No puedes quitar este anuncio.' });
    const resultado = await anuncios.eliminar(req.params.id);
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.json({ ok: true });
  } catch (error) {
    log.error('[ANUNCIOS] Error al eliminar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo quitar el anuncio.' });
  }
});

// ---------- Buzón anónimo de sugerencias ----------
// Las imágenes llegan en memoria (multipart) y se guardan en MongoDB junto a
// la sugerencia. No se registra quién la envió.
const subirImagenesSugerencia = multer({
  storage: multer.memoryStorage(),
  limits: { files: sugerencias.MAX_IMAGENES, fileSize: sugerencias.MAX_BYTES_IMAGEN, fields: 10, fieldSize: 16 * 1024 },
}).array('imagenes', sugerencias.MAX_IMAGENES);

function recibirImagenesSugerencia(req, res, next) {
  subirImagenesSugerencia(req, res, (error) => {
    if (!error) return next();
    const mensajes = {
      LIMIT_FILE_SIZE: 'Cada imagen debe pesar menos de 2 MB.',
      LIMIT_FILE_COUNT: `Puedes adjuntar hasta ${sugerencias.MAX_IMAGENES} imágenes.`,
      LIMIT_UNEXPECTED_FILE: `Puedes adjuntar hasta ${sugerencias.MAX_IMAGENES} imágenes.`,
    };
    res.status(400).json({ ok: false, error: mensajes[error.code] || 'No se pudieron recibir las imágenes.' });
  });
}

app.post('/api/sugerencias', verifyToken, recibirImagenesSugerencia, async (req, res) => {
  if (!usuarioActivo(req, res)) return;
  try {
    const resultado = await sugerencias.crearSugerencia({
      uid: req.user.uid,
      categoria: req.body?.categoria,
      tema: req.body?.tema,
      titulo: req.body?.titulo,
      descripcion: req.body?.descripcion,
      archivos: req.files || [],
    });
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.status(201).json({ ok: true });
  } catch (error) {
    log.error('[SUGERENCIAS] Error al guardar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo enviar la sugerencia. Inténtalo de nuevo.' });
  }
});

app.get('/api/admin/sugerencias', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json({ ok: true, ...(await sugerencias.listarSugerencias(req.query)) });
  } catch (error) {
    log.error('[SUGERENCIAS] Error al listar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudieron cargar las sugerencias.' });
  }
});

app.patch('/api/admin/sugerencias/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    const resultado = await sugerencias.cambiarEstado(req.params.id, req.body?.estado);
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.json({ ok: true });
  } catch (error) {
    log.error('[SUGERENCIAS] Error al cambiar estado:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo actualizar la sugerencia.' });
  }
});

app.delete('/api/admin/sugerencias/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    const resultado = await sugerencias.eliminarSugerencia(req.params.id);
    if (!resultado.ok) return res.status(resultado.estado).json({ ok: false, error: resultado.error });
    res.json({ ok: true });
  } catch (error) {
    log.error('[SUGERENCIAS] Error al eliminar:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo eliminar la sugerencia.' });
  }
});

app.get('/api/admin/sugerencias/imagenes/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    const imagen = await sugerencias.obtenerImagen(req.params.id);
    if (!imagen) return res.status(404).json({ ok: false, error: 'Imagen no encontrada.' });
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(imagen.tipo).send(imagen.datos);
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo cargar la imagen.' });
  }
});

// Calidad de las respuestas del asistente para el dashboard (solo totales
// anónimos, visible para cualquier usuario con sesión).
app.get('/api/asistente/calidad', verifyToken, async (req, res) => {
  try {
    res.json({ ok: true, ...(await auditoria.calidadReciente(30)) });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'No se pudo obtener la calidad de las respuestas.' });
  }
});

app.put('/api/consultas/:id/valoracion', verifyToken, async (req, res) => {
  try {
    const { valor = null, motivo = null } = req.body || {};
    const resultado = await auditoria.valorarConsulta(req.params.id, valor, motivo);
    if (!resultado.ok) {
      const [estado, mensaje] = ERRORES_VALORACION[resultado.motivo] || [400, 'No se pudo guardar la valoración.'];
      return res.status(estado).json({ ok: false, error: mensaje });
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Reportes descargables (mismos filtros que la pantalla de Auditoría).
const FORMATOS_REPORTE = {
  excel: { generar: reportesAuditoria.generarExcel, tipo: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pdf: { generar: reportesAuditoria.generarPdf, tipo: 'application/pdf' },
};

app.get('/api/admin/auditoria/reporte/:formato', verifyToken, requireAdmin, async (req, res) => {
  const formato = FORMATOS_REPORTE[req.params.formato];
  if (!formato) return res.status(404).json({ ok: false, error: 'Formato de reporte no disponible.' });
  try {
    const { buffer, nombre } = await formato.generar(req.query);
    res.setHeader('Content-Type', formato.tipo);
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(Buffer.from(buffer));
  } catch (error) {
    log.error('[AUDITORIA] No se pudo generar el reporte:', error);
    res.status(500).json({ ok: false, error: 'No se pudo generar el reporte.' });
  }
});

// ============================================================
// INICIAR SERVIDOR
// ============================================================

const PORT = process.env.PORT || 8000;
const HOST = process.env.HOST || "0.0.0.0";

let servidorHttp = null;

async function cerrarServidor(senal) {
  console.log(`[SERVER] Cerrando por ${senal}...`);
  if (servidorHttp) {
    await new Promise((resolve) => servidorHttp.close(resolve));
  }
  await cerrarConexionMongo().catch((error) =>
    console.error('[MONGO] Error al cerrar la conexión:', error.message)
  );
  process.exit(0);
}

process.on('SIGINT', () => cerrarServidor('SIGINT'));
process.on('SIGTERM', () => cerrarServidor('SIGTERM'));

connectDB()
  .then(async () => {
    // El sistema arranca sin categorías: las crea el Administrador desde el
    // panel. Aquí solo se registra el estado inicial en el log.
    await ragCategorias.inicializarRag().catch((error) =>
      console.error('[RAG] No se pudo inicializar el RAG:', error.message)
    );

    servidorHttp = app.listen(PORT, HOST, () => {
      console.log(`Servidor corriendo en http://${HOST}:${PORT}`);
      log.debug(`RAG_SCORE_THRESHOLD=${RAG_SCORE_THRESHOLD}`);
      log.debug(`RAG_LIMIT=${RAG_LIMIT}`);
      log.debug(`RAG_NUM_CANDIDATES=${RAG_NUM_CANDIDATES}`);
      log.debug(`EMBEDDING_CONCURRENCY=${EMBEDDING_CONCURRENCY}`);
      log.debug(`OTP_RESEND_SECONDS=${OTP_RESEND_SECONDS} OTP_DAILY_LIMIT=${OTP_DAILY_LIMIT}`);
    });
    servicioRecordatoriosStarlink.iniciar();
    purgarPapeleraExpirada().catch((error) => console.error('[PAPELERA] Error al purgar al iniciar:', error.message));
    setInterval(() => {
      purgarPapeleraExpirada().catch((error) => console.error('[PAPELERA] Error al purgar:', error.message));
    }, 60 * 60 * 1000);
  })
  .catch((error) => {
    console.error("Fallo al conectar con MongoDB Atlas:", error);
  });
