'use strict';

const { hashContenido, similitudCoseno } = require('../utils/texto');
const { obtenerClavesGemini } = require('../utils/gemini');
const { getDatabase } = require('../db/mongodb');

const COLLECTION_STATUS = 'inventario_sync_status';
const DATABASE_INVENTARIOS = 'inventarios';
const EMBEDDING_MODEL = process.env.INVENTARIO_EMBEDDING_MODEL || 'gemini-embedding-001';
const VECTOR_INDEXES = {
  mwd: process.env.INVENTARIO_MWD_VECTOR_INDEX || 'vector_index_inventario_mwd',
  motores: process.env.INVENTARIO_MOTORES_VECTOR_INDEX || 'vector_index_inventario_motores',
};
const VECTOR_LIMIT = 5;
const BATCH_SIZE = 5;
const EMBEDDING_MIN_INTERVAL_MS = Number(process.env.INVENTARIO_EMBEDDING_MIN_INTERVAL_MS || 1000);
const EMBEDDING_MAX_RETRIES = Number(process.env.INVENTARIO_EMBEDDING_MAX_RETRIES || 3);
const MAX_AUTOMATIC_RETRY_WAIT_MS = 2 * 60 * 1000;
const SYNC_STALE_AFTER_MS = 2 * 60 * 1000;
// Las limpiezas (deleteMany/dropCollection) quedan desactivadas por defecto.
// Para habilitarlas hay que definir PERMITIR_LIMPIEZA=true de forma explícita.
const PERMITIR_LIMPIEZA = process.env.PERMITIR_LIMPIEZA === 'true';
const INVENTORIES = {
  mwd: {
    tipo: 'mwd',
    label: 'Inventario MWD',
    database: DATABASE_INVENTARIOS,
    collection: 'inventario_mwd',
    // `codigo` (id de MySQL) solo es la clave de sincronización: se guarda en
    // el documento para el upsert pero no forma parte de los datos visibles.
    fields: [
      'tool_type',
      'tool_id',
      'location',
      'requires_maintenance',
      'run_hours',
      'circulated_hours',
      'percentage',
      'last_maintenance_date',
      'status',
      'notes',
      'created_at',
      'updated_at',
      'nombre',
      'descripcion',
      'estado',
      'ubicacion',
      'ultimo_mantenimiento',
      'observaciones',
    ],
    textFields: ['nombre', 'descripcion', 'estado', 'ubicacion', 'ultimo_mantenimiento', 'observaciones'],
  },
  motores: {
    tipo: 'motor',
    label: 'Inventario Motores',
    database: DATABASE_INVENTARIOS,
    collection: 'inventario_motores',
    fields: [
      'seccion_id',
      'tipo_equipo_id',
      'seccion',
      'nombre',
      'descripcion',
      'serial_number',
      'pin_box_cnx',
      'und',
      'ubicacion_id',
      'estado',
      'estado_id',
      'ubicacion',
      'inspeccion',
      'inspeccion_id',
      'observaciones',
      'fecha_registro',
    ],
  },
};

const running = new Map();
let destinationTypesMigrationPromise = null;
let ultimoInicioEmbedding = 0;

function obtenerColeccionVectores(tipo) {
  const inventario = INVENTORIES[tipo];
  if (!inventario) throw new Error('Tipo de inventario no válido.');
  return getDatabase(inventario.database).collection(inventario.collection);
}

// Proyección para las consultas que no usan el vector (~7–9 KB por registro).
const SIN_VECTOR = Object.freeze({ projection: Object.freeze({ embedding: 0 }) });

// Las colecciones se crean una sola vez: antes cada pregunta al chat repetía
// 3 listCollections (~0,5 s). Si falla, el siguiente llamado lo reintenta.
let preparacionPromise = null;
function prepararColeccionesInventario() {
  if (!preparacionPromise) {
    preparacionPromise = prepararColeccionesInventarioUnaVez().catch((error) => {
      preparacionPromise = null;
      throw error;
    });
  }
  return preparacionPromise;
}

async function prepararColeccionesInventarioUnaVez() {
  const statusDB = getDatabase(DATABASE_INVENTARIOS);
  const statusCollections = await statusDB.listCollections({}, { nameOnly: true }).toArray();
  if (!statusCollections.some((collection) => collection.name === COLLECTION_STATUS)) {
    try {
      await statusDB.createCollection(COLLECTION_STATUS);
    } catch (error) {
      if (error.code !== 48) throw error;
    }
  }
  for (const inventario of Object.values(INVENTORIES)) {
    const db = getDatabase(inventario.database);
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    if (collections.some((collection) => collection.name === inventario.collection)) continue;
    try {
      await db.createCollection(inventario.collection);
    } catch (error) {
      if (error.code !== 48) throw error;
    }
  }
  if (!destinationTypesMigrationPromise) {
    destinationTypesMigrationPromise = Promise.all(Object.entries(INVENTORIES).map(([key, inventario]) => {
      const legacyTypes = key === 'motores' ? ['motores'] : [];
      if (!legacyTypes.length) return Promise.resolve();
      return obtenerColeccionVectores(key).updateMany(
        { tipo: { $in: legacyTypes } },
        { $set: { tipo: inventario.tipo } }
      );
    })).catch((error) => {
      destinationTypesMigrationPromise = null;
      throw error;
    });
  }
  await destinationTypesMigrationPromise;
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function esperarIntervaloEmbedding() {
  const ahora = Date.now();
  const siguienteInicio = Math.max(ahora, ultimoInicioEmbedding + EMBEDDING_MIN_INTERVAL_MS);
  ultimoInicioEmbedding = siguienteInicio;
  const espera = siguienteInicio - ahora;
  if (espera) await esperar(espera);
}

function obtenerEsperaDeReintento(response, cuerpo) {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.ceil(retryAfter * 1000);

  const retryInfo = cuerpo?.error?.details?.find((detalle) => detalle['@type']?.endsWith('.RetryInfo'));
  const retryDelay = String(retryInfo?.retryDelay || '').match(/^(\d+(?:\.\d+)?)s$/);
  if (retryDelay) return Math.ceil(Number(retryDelay[1]) * 1000);
  return 60000;
}

function resumirErrorGemini(status, cuerpo) {
  const mensaje = String(cuerpo?.error?.message || '').replace(/\s+/g, ' ').trim();
  if (status === 429) {
    return `Gemini alcanzó el límite temporal de solicitudes. La sincronización guardó los lotes anteriores; espera el reinicio de cuota y vuelve a sincronizar.`;
  }
  return `Gemini embeddings respondió HTTP ${status}${mensaje ? `: ${mensaje}` : '.'}`;
}

function obtenerConfiguracionPuente(tipo) {
  const inventario = INVENTORIES[tipo];
  if (!inventario) throw new Error('Tipo de inventario no válido.');

  const bridgeUrl = process.env.INVENTORY_BRIDGE_URL;
  const bridgeToken = process.env.INVENTORY_BRIDGE_TOKEN;
  if (!bridgeUrl || !bridgeToken) {
    throw new Error('Configura INVENTORY_BRIDGE_URL e INVENTORY_BRIDGE_TOKEN para conectar con el puente seguro del hosting.');
  }
  let url;
  try {
    url = new URL(bridgeUrl);
  } catch {
    throw new Error('INVENTORY_BRIDGE_URL no contiene una URL válida.');
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('INVENTORY_BRIDGE_URL debe usar HTTPS fuera del entorno local.');
  }
  return { ...inventario, bridgeUrl: url, bridgeToken };
}

function normalizarValor(valor) {
  if (valor === null || valor === undefined) return '';
  if (valor instanceof Date) return valor.toISOString();
  if (Buffer.isBuffer(valor)) return valor.toString('utf8');
  return String(valor).trim();
}

function construirTextoPlano(tipo, metadata, fields) {
  const etiquetas = {
    nombre: 'nombre',
    descripcion: 'descripción',
    seccion: 'sección',
    seccion_id: 'identificador de sección',
    tipo_equipo_id: 'identificador de tipo de equipo',
    serial_number: 'número de serie',
    pin_box_cnx: 'conexión',
    und: 'unidades',
    ubicacion_id: 'identificador de ubicación',
    estado: 'estado',
    estado_id: 'identificador de estado',
    ubicacion: 'ubicación',
    inspeccion: 'inspección',
    inspeccion_id: 'identificador de inspección',
    ultimo_mantenimiento: 'último mantenimiento',
    observaciones: 'observaciones',
    fecha_registro: 'fecha de registro',
  };
  const detalles = fields
    .filter((field) => metadata[field])
    .map((field) => `${etiquetas[field] || field} ${metadata[field]}`);
  const nombre = tipo === 'mwd' ? 'Inventario MWD' : 'Inventario de motores';
  return `${nombre}${detalles.length ? `: ${detalles.join('; ')}` : ''}.`;
}

function obtenerClaveGemini() {
  const [clave] = obtenerClavesGemini();
  if (!clave) throw new Error('No está configurada una clave de Google Gemini para generar embeddings de inventario.');
  return clave;
}

// Caché de vectores de preguntas del chat (las sincronizaciones no la usan).
const CACHE_CONSULTAS_MAX = 200;
const CACHE_CONSULTAS_TTL_MS = 30 * 60 * 1000;
const cacheEmbeddingsConsulta = new Map();

async function generarEmbeddingConsulta(pregunta) {
  const clave = String(pregunta || '').trim().toLowerCase();
  const cacheado = cacheEmbeddingsConsulta.get(clave);
  if (cacheado && cacheado.expira > Date.now()) return cacheado.embedding;
  const embedding = await generarEmbeddingInventario(clave, { consulta: true });
  cacheEmbeddingsConsulta.delete(clave);
  cacheEmbeddingsConsulta.set(clave, { embedding, expira: Date.now() + CACHE_CONSULTAS_TTL_MS });
  if (cacheEmbeddingsConsulta.size > CACHE_CONSULTAS_MAX) {
    cacheEmbeddingsConsulta.delete(cacheEmbeddingsConsulta.keys().next().value);
  }
  return embedding;
}

// `consulta`: pregunta del chat. No pasa por el intervalo de 1 s (pensado para
// la sincronización masiva, hacía fila entre usuarios) y no espera minutos de
// reintentos: si Gemini está limitado, el chat sigue con la búsqueda por texto.
async function generarEmbeddingInventario(texto, { consulta = false } = {}) {
  const maxReintentos = consulta ? 1 : EMBEDDING_MAX_RETRIES;
  for (let intento = 0; intento <= maxReintentos; intento += 1) {
    if (!consulta) await esperarIntervaloEmbedding();
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1/models/${encodeURIComponent(EMBEDDING_MODEL)}:embedContent?key=${encodeURIComponent(obtenerClaveGemini())}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: `models/${EMBEDDING_MODEL}`,
          content: { parts: [{ text: texto }] },
          outputDimensionality: 768,
        }),
        signal: AbortSignal.timeout(30000),
      }
    );
    if (response.ok) {
      const data = await response.json();
      const embedding = data?.embedding?.values;
      if (!Array.isArray(embedding) || embedding.length !== 768) {
        throw new Error(`Gemini no devolvió un vector válido de 768 dimensiones para ${EMBEDDING_MODEL}.`);
      }
      return embedding;
    }

    const body = await response.text();
    let errorBody;
    try {
      errorBody = JSON.parse(body);
    } catch {
      errorBody = null;
    }
    if (response.status !== 429 || intento === maxReintentos) {
      throw new Error(resumirErrorGemini(response.status, errorBody));
    }

    const delay = consulta
      ? Math.min(obtenerEsperaDeReintento(response, errorBody), 2000)
      : obtenerEsperaDeReintento(response, errorBody);
    if (delay > MAX_AUTOMATIC_RETRY_WAIT_MS) {
      const minutos = Math.ceil(delay / 60000);
      throw new Error(`Gemini indicó que la cuota no se restablecerá durante aproximadamente ${minutos} minutos. Se conservaron los lotes completados; espera ese plazo y vuelve a sincronizar.`);
    }
    console.warn(`[INVENTARIO] Gemini aplicó un límite temporal; reintento ${intento + 1}/${maxReintentos} en ${Math.ceil(delay / 1000)} segundos.`);
    await esperar(delay);
  }
}

async function guardarEstado(tipo, actualizacion) {
  await getDatabase(DATABASE_INVENTARIOS).collection(COLLECTION_STATUS).updateOne(
    { _id: tipo },
    { $set: { tipo, actualizadoEn: new Date(), ...actualizacion } },
    { upsert: true }
  );
}

async function leerFilasDesdePuente(tipo, config) {
  const url = new URL(config.bridgeUrl);
  url.searchParams.set('tipo', tipo);
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${config.bridgeToken}`,
      'X-Inventory-Token': config.bridgeToken,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(120000),
  });
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error(`El puente de inventarios devolvió una respuesta no JSON (HTTP ${response.status}). Verifica que el archivo PHP esté instalado y que la URL sea correcta.`);
  }
  const payload = await response.json();
  if (!response.ok || payload.ok !== true) {
    throw new Error(payload.error || `El puente de inventarios respondió HTTP ${response.status}.`);
  }
  if (payload.tipo !== tipo || !Array.isArray(payload.registros)) {
    throw new Error('El puente de inventarios devolvió un formato de datos no válido.');
  }
  if (payload.registros.length > 10000) {
    throw new Error('El puente devolvió más de 10.000 registros; se detuvo la sincronización para evitar una carga incompleta.');
  }
  return payload.registros;
}

async function ejecutarSincronizacion(tipo, config, job) {
  try {
    await prepararColeccionesInventario();
    await guardarEstado(tipo, {
      estado: job.estado,
      progreso: job.progreso,
      procesados: job.procesados,
      total: job.total,
      iniciadoEn: job.iniciadoEn,
      error: null,
    });
    const rows = await leerFilasDesdePuente(tipo, config);
    const tipoDocumento = INVENTORIES[tipo].tipo;

    const codigosActuales = rows.map((row) => normalizarValor(row.codigo));
    if (codigosActuales.some((codigo) => !codigo)) {
      throw new Error('Se encontró un registro sin código; la sincronización se detuvo para evitar datos ambiguos.');
    }
    if (new Set(codigosActuales).size !== codigosActuales.length) {
      throw new Error('El inventario contiene códigos duplicados; la sincronización se detuvo sin borrar los registros previos.');
    }

    job.total = rows.length;
    await guardarEstado(tipo, {
      estado: job.estado,
      progreso: rows.length ? 0 : 100,
      procesados: 0,
      total: rows.length,
      iniciadoEn: job.iniciadoEn,
      error: null,
    });

    const collection = obtenerColeccionVectores(tipo);
    const { fields, textFields = fields } = INVENTORIES[tipo];
    const existentes = await collection.find(
      { tipo: tipoDocumento },
      { projection: { codigo: 1, contenido_hash: 1, embedding_modelo: 1, embedding: 1 } }
    ).toArray();
    const existentesPorCodigo = new Map(existentes.map((documento) => [documento.codigo, documento]));

    for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
      const lote = rows.slice(offset, offset + BATCH_SIZE);
      const operaciones = [];
      for (const row of lote) {
        const codigo = normalizarValor(row.codigo);
        const metadata = Object.fromEntries(fields
          .map((field) => [field, normalizarValor(row[field])])
          .filter(([, value]) => value !== ''));
        const textoPlano = construirTextoPlano(tipo, metadata, textFields);
        const contenidoHash = hashContenido(textoPlano);
        const existente = existentesPorCodigo.get(codigo);
        const embeddingValido = Array.isArray(existente?.embedding) && existente.embedding.length === 768;
        const embeddingSinCambio = embeddingValido
          && existente.contenido_hash === contenidoHash
          && existente.embedding_modelo === EMBEDDING_MODEL;
        const embedding = embeddingSinCambio
          ? existente.embedding
          : await generarEmbeddingInventario(textoPlano);
        operaciones.push({
          updateOne: {
            filter: { tipo: tipoDocumento, codigo },
            update: {
              $set: {
                tipo: tipoDocumento,
                codigo,
                texto_plano: textoPlano,
                embedding,
                contenido_hash: contenidoHash,
                embedding_modelo: EMBEDDING_MODEL,
                metadata_original: metadata,
                fecha_sync: new Date(),
              },
            },
            upsert: true,
          },
        });
      }
      if (operaciones.length) {
        await collection.bulkWrite(operaciones, { ordered: true });
      }
      job.procesados = offset + lote.length;
      job.progreso = job.total ? Math.floor((job.procesados / job.total) * 100) : 100;
      await guardarEstado(tipo, {
        estado: job.estado,
        progreso: job.progreso,
        procesados: job.procesados,
        total: job.total,
        iniciadoEn: job.iniciadoEn,
        error: null,
      });
    }

    if (PERMITIR_LIMPIEZA) {
      if (rows.length) {
        await collection.deleteMany({ tipo: tipoDocumento, codigo: { $nin: codigosActuales } });
      } else {
        await collection.deleteMany({ tipo: tipoDocumento });
      }
    } else {
      console.warn(`[INVENTARIO] Limpieza de registros obsoletos omitida para ${tipoDocumento} (PERMITIR_LIMPIEZA != true).`);
    }

    job.estado = 'completado';
    job.progreso = 100;
    job.completadoEn = new Date();
    await guardarEstado(tipo, {
      estado: job.estado,
      progreso: 100,
      procesados: job.procesados,
      total: job.total,
      ultimaSync: job.completadoEn,
      completadoEn: job.completadoEn,
      error: null,
    });
    console.log(`[INVENTARIO] Sincronización ${tipo} completada: ${job.procesados} registros.`);
  } catch (error) {
    job.estado = 'error';
    job.error = error.message;
    await guardarEstado(tipo, {
      estado: job.estado,
      progreso: job.progreso,
      procesados: job.procesados,
      total: job.total,
      error: error.message,
    }).catch((errorEstado) => {
      console.error(`[INVENTARIO] No se pudo guardar el estado de error de ${tipo}:`, errorEstado.message);
    });
    console.error(`[INVENTARIO] Error al sincronizar ${tipo}:`, error.message);
  } finally {
    running.delete(tipo);
    // Los totales y vectores del inventario cambiaron: se vuelven a leer.
    disponibilidadCache = null;
    vectoresEnMemoria.clear();
  }
}

function iniciarSincronizacion(tipo) {
  if (!INVENTORIES[tipo]) throw new Error('Tipo de inventario no válido.');
  if (running.size > 0) {
    const [tipoActivo, estado] = running.entries().next().value;
    return { iniciada: false, tipoActivo, estado };
  }

  const config = obtenerConfiguracionPuente(tipo);
  const job = {
    tipo,
    estado: 'sincronizando',
    progreso: 0,
    procesados: 0,
    total: 0,
    iniciadoEn: new Date(),
  };
  running.set(tipo, job);
  ejecutarSincronizacion(tipo, config, job);
  return { iniciada: true, estado: job };
}

async function obtenerEstados() {
  const mongoDb = getDatabase(DATABASE_INVENTARIOS);
  await prepararColeccionesInventario();
  const estados = await mongoDb.collection(COLLECTION_STATUS).find({}).toArray();
  const porTipo = new Map(estados.map((estado) => [estado.tipo, estado]));
  const resultado = {};

  for (const [key, inventario] of Object.entries(INVENTORIES)) {
    const guardado = porTipo.get(key) || {};
    const job = running.get(key);
    const estadoActualizadoEn = guardado.actualizadoEn
      ? new Date(guardado.actualizadoEn).getTime()
      : 0;
    const sincronizacionCaducada = Date.now() - estadoActualizadoEn > SYNC_STALE_AFTER_MS;
    if (guardado.estado === 'sincronizando' && !job && sincronizacionCaducada) {
      guardado.estado = 'error';
      guardado.error = 'La sincronización se interrumpió al reiniciar el servicio. Iníciala nuevamente.';
      await guardarEstado(key, {
        estado: guardado.estado,
        error: guardado.error,
      });
    }
    const totalRegistros = await obtenerColeccionVectores(key)
      .countDocuments({ tipo: inventario.tipo });
    resultado[key] = {
      tipo: inventario.tipo,
      nombre: inventario.label,
      estado: job?.estado || guardado.estado || 'pendiente',
      progreso: job?.progreso ?? guardado.progreso ?? 0,
      procesados: job?.procesados ?? guardado.procesados ?? 0,
      total: job?.total ?? guardado.total ?? totalRegistros,
      totalRegistros,
      ultimaSync: guardado.ultimaSync || null,
      error: job?.error || (guardado.estado === 'error' ? guardado.error : null),
    };
  }
  return resultado;
}

function normalizarConsultaInventario(pregunta) {
  return String(pregunta || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\bbaterias?\b/g, 'battery')
    .replace(/\bpulsars?\b/g, 'pulser')
    .replace(/\btransmisores?\b/g, 'transmiter')
    .replace(/\btransmitters?\b/g, 'transmiter')
    // Laptops: errores de tipeo frecuentes ("laptos", "lapto", "lap top",
    // "labtop") y sinónimos en español. Sin esto la pregunta no se reconocía
    // como de inventario y caía en la búsqueda de documentos, que solo
    // devuelve unos pocos fragmentos (por eso contaba 5 de 13 laptops).
    .replace(/\b(?:lap\s?tops?|lap\s?tos?|labtops?|laptoos?|portatiles?|notebooks?)\b/g, 'laptops');
}

function normalizarTerminosEquipo(texto) {
  return normalizarConsultaInventario(texto)
    .match(/[\p{L}\p{N}]+/gu)
    ?.map((termino) => termino.length > 4 && termino.endsWith('s') ? termino.slice(0, -1) : termino)
    || [];
}

function extraerFiltroPorcentaje(texto) {
  const normalizado = normalizarConsultaInventario(texto);
  const coincidencia = normalizado.match(
    /\b(?:mas|mayor)\s+(?:de|que)\s*(\d+(?:[.,]\d+)?)\s*%?|\b(?:menos|menor)\s+(?:de|que)\s*(\d+(?:[.,]\d+)?)\s*%?|(?:>=|≥|<=|≤|>|<)\s*(\d+(?:[.,]\d+)?)\s*%?/
  );
  if (!coincidencia) return null;

  const valor = Number((coincidencia[1] || coincidencia[2] || coincidencia[3]).replace(',', '.'));
  if (!Number.isFinite(valor) || valor < 0 || valor > 100) return null;

  const operador = coincidencia[1]
    ? 'gt'
    : coincidencia[2]
      ? 'lt'
      : ({ '>': 'gt', '>=': 'gte', '≥': 'gte', '<': 'lt', '<=': 'lte', '≤': 'lte' }[
        coincidencia[0].match(/^(>=|≥|<=|≤|>|<)/)?.[0]
      ]);

  return operador ? { operador, valor } : null;
}

function obtenerPorcentajeInventario(metadata = {}) {
  const valorDirecto = metadata.percentage;
  const coincidenciaDescripcion = String(metadata.descripcion || metadata.description || '')
    .match(/\bporcentaje\s+(\d+(?:[.,]\d+)?)\s*%?/i);
  const valor = valorDirecto !== undefined && valorDirecto !== null && valorDirecto !== ''
    ? valorDirecto
    : coincidenciaDescripcion?.[1];
  if (valor === undefined || valor === null || valor === '') return null;

  const porcentaje = Number(String(valor).replace('%', '').replace(',', '.').trim());
  return Number.isFinite(porcentaje) ? porcentaje : null;
}

function coincideEstadoOperativo(metadata = {}) {
  const estado = normalizarConsultaInventario(metadata.status || metadata.estado || '');
  return /^(?:operative|operativ[oa]|active|activ[oa]|funcionando)$/.test(estado);
}

let nombresEquipoMwdEnCache = [];
let cacheNombresEquipoMwdExpira = 0;

async function obtenerNombresEquipoMWD() {
  if (cacheNombresEquipoMwdExpira > Date.now()) return nombresEquipoMwdEnCache;
  await prepararColeccionesInventario();
  const nombres = await obtenerColeccionVectores('mwd').distinct(
    'metadata_original.nombre',
    { tipo: INVENTORIES.mwd.tipo, 'metadata_original.nombre': { $type: 'string', $ne: '' } }
  );
  nombresEquipoMwdEnCache = nombres
    .filter((nombre) => typeof nombre === 'string' && nombre.trim())
    .map((nombre) => ({
      nombre: nombre.trim(),
      terminos: normalizarTerminosEquipo(nombre),
      terminosAlternativos: normalizarTerminosEquipo(nombre).includes('electronic')
        ? [['electronico']]
        : [],
    }))
    .filter((equipo) => equipo.terminos.length)
    .sort((a, b) => b.terminos.length - a.terminos.length);
  cacheNombresEquipoMwdExpira = Date.now() + 60 * 1000;
  return nombresEquipoMwdEnCache;
}

function buscarEquipoEnPregunta(pregunta, nombresEquipo) {
  const terminosConsulta = normalizarTerminosEquipo(pregunta);
  return nombresEquipo.filter((equipo) => {
    const variantes = [equipo.terminos, ...equipo.terminosAlternativos];
    return variantes.some((terminos) => (
      terminos.length <= terminosConsulta.length
      && terminosConsulta.some((_, inicio) => (
        terminos.every((termino, indice) => terminosConsulta[inicio + indice] === termino)
      ))
    ));
  });
}

const PALABRAS_VACIAS_INVENTARIO = new Set([
  'a', 'al', 'algun', 'alguna', 'algunas', 'algunos', 'como', 'con', 'cual',
  'cuales', 'cuando', 'cuanta', 'cuantas', 'cuanto', 'cuantos', 'de', 'del',
  'dame', 'donde', 'el', 'ella', 'en', 'es', 'esta', 'este', 'hay', 'la',
  'las', 'lo', 'los', 'mas', 'mi', 'para', 'por', 'que', 'se', 'sobre', 'su',
  'sus', 'tenemos', 'tiene', 'tienen', 'un', 'una', 'uno', 'unos', 'unas',
  'tenemo', 'y', 'informacion', 'inventario', 'segun', 'podrias', 'podria', 'darme',
  'exacta', 'exacto', 'exactamente', 'tambien', 'como',
  'operativa', 'operativo', 'activo', 'activa', 'funcionando',
]);

const PALABRAS_INTENCION_INVENTARIO = new Set([
  ...PALABRAS_VACIAS_INVENTARIO,
  'dame', 'descripciones', 'descripcion', 'nota', 'notas', 'observacion',
  'observaciones', 'detalle', 'detalles', 'nombre', 'nombres', 'codigo',
  'codigos', 'equipo', 'equipos', 'electronico', 'electronicos', 'kit',
  'starlink', 'listado', 'listar', 'nombra', 'nombres', 'todas', 'todos',
  'toda', 'todo', 'sus', 'su', 'cuantas', 'cuantos', 'cuanta', 'cuanto',
  'operativa', 'operativo', 'activo', 'activa', 'funcionando',
]);

// Preguntas que nombran un equipo pero piden conocimiento, no registros:
// "qué pasa si pongo 2 baterías por debajo del electrónico", "según el manual
// de capacitación, cómo se conecta el pulser". Antes "qué pasa" coincidía con
// el patrón de listado (`que\s+\w+`) y el atajo devolvía los Tool IDs en vez
// de ir al RAG. Si la pregunta cita un documento o es conceptual, ningún
// atajo del inventario la responde.
const PATRON_REFERENCIA_DOCUMENTO = /\b(?:manual(?:es)?|capacitacion\w*|procedimiento\w*|instructivo\w*|norma\w*|guia\w*|documento\w*|(?:segun|de\s+acuerdo\s+(?:a|al|con))\s+(?!(?:el\s+|la\s+|los\s+|las\s+)?(?:inventario|registro|sistema|kit|rack))\w)/;
const PATRON_PREGUNTA_CONCEPTUAL = /\b(?:que\s+(?:pasa|pasaria|sucede|sucederia|ocurre|ocurriria|hace|hacen|significa|funcion|riesgo\w*|precaucion\w*|cuidado\w*)|por\s*que|para\s+que|como\s+(?:se|funciona\w*|debo|puedo|hago|instal\w*|conect\w*|arm\w*|carg\w*|cambi\w*|coloc\w*|configur\w*|calibr\w*)|explica\w*|se\s+(?:debe|puede)|si\s+(?:pongo|coloco|conecto|uso|instalo|cambio|invierto|monto))\b/;

function esPreguntaDeDocumentacion(pregunta) {
  const texto = String(pregunta || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
  return PATRON_REFERENCIA_DOCUMENTO.test(texto) || PATRON_PREGUNTA_CONCEPTUAL.test(texto);
}

async function clasificarConsultaEquipoMWD(pregunta, contexto = []) {
  if (esPreguntaDeDocumentacion(pregunta)) return null;
  const nombresEquipo = await obtenerNombresEquipoMWD();
  let preguntaEquipo = pregunta;
  let equipoEncontrado = buscarEquipoEnPregunta(pregunta, nombresEquipo)[0] || null;
  const preguntaNormalizada = normalizarConsultaInventario(pregunta).trim();
  const esSeguimientoDeEquipo = /^(?:y\s+)?(?:su|sus|ese|esa|esos|esas|ellos|ellas)\b/i.test(preguntaNormalizada)
    || (/^(?:y\s+)?(?:en\s+que|donde|cuales|que)\b/.test(preguntaNormalizada)
      && /\b(?:kit|ubicacion|lugar)\b/.test(preguntaNormalizada));
  if (!equipoEncontrado && esSeguimientoDeEquipo && Array.isArray(contexto)) {
    for (const mensaje of contexto.slice(-6).reverse()) {
      const equipoContextual = buscarEquipoEnPregunta(mensaje, nombresEquipo)[0];
      if (!equipoContextual) continue;
      preguntaEquipo = `${mensaje} ${pregunta}`;
      equipoEncontrado = equipoContextual;
      break;
    }
  }
  if (!equipoEncontrado) return null;

  const textoIntencion = normalizarConsultaInventario(preguntaEquipo);
  const solicitaDescripcion = /\bdescripci\w*\b/.test(textoIntencion);
  const solicitaNotas = /\b(?:nota|notas|observaci\w*)\b/.test(textoIntencion);
  const solicitaListado = /\b(?:cuant\w*|cantidad|numero|total|nombra\w*|lista\w*|enumer\w*|cuales|que\s+\w+|how\s+many|list|name)\b/.test(textoIntencion);
  const solicitaEstadoOperativo = /\b(?:operativ\w*|activ\w*|funcionando)\b/.test(textoIntencion);
  const solicitaConteo = /\b(?:cuant\w*|cantidad|numero|total)\b/.test(textoIntencion);
  const filtroPorcentaje = extraerFiltroPorcentaje(textoIntencion);
  const solicitaDetalleOperativos = /\b(?:cuales|lista\w*|enumer\w*|nombra\w*|muestra\w*|detalles?)\b/.test(textoIntencion)
    || (solicitaEstadoOperativo && !solicitaConteo && /\bque\b/.test(textoIntencion));
  const solicitaUbicacion = /\b(?:donde|ubicacion|ubicado|ubicada|kit|kits)\b/.test(textoIntencion)
    && /\b(?:que|cual|cuales|donde|est[aá]n|estan|ubicad[oa]s?)\b/.test(textoIntencion);
  const kit = textoIntencion.match(/\bkit\s*0*(\d+)\b/);
  const terminosEquipo = new Set([
    ...equipoEncontrado.terminos,
    ...equipoEncontrado.terminosAlternativos.flat(),
  ]);
  const terminosRegistro = solicitaEstadoOperativo || solicitaListado
    ? []
    : normalizarTerminosEquipo(pregunta)
      .filter((termino) => !PALABRAS_INTENCION_INVENTARIO.has(termino)
        && !/^(?:descrip|observacion|nota|electronico)/.test(termino)
        && !terminosEquipo.has(termino)
        && !/^\d+$/.test(termino));
  const filtro = {
    tipo: INVENTORIES.mwd.tipo,
    'metadata_original.nombre': equipoEncontrado.nombre,
  };
  if (kit) {
    filtro['metadata_original.ubicacion'] = new RegExp(`^kit\\s*0*${kit[1]}$`, 'i');
  }

  return {
    equipo: { nombre: equipoEncontrado.nombre, etiqueta: equipoEncontrado.nombre },
    solicitaListado,
    solicitaDescripcion,
    solicitaNotas,
    solicitaEstadoOperativo,
    solicitaDetalleOperativos,
    filtroPorcentaje,
    solicitaUbicacion,
    terminosRegistro,
    kit: kit?.[1] || null,
    filtro,
  };
}

async function clasificarConsultasEquipoMWD(pregunta) {
  if (esPreguntaDeDocumentacion(pregunta)) return [];
  const nombresEquipo = await obtenerNombresEquipoMWD();
  const equiposEncontrados = buscarEquipoEnPregunta(pregunta, nombresEquipo);
  if (equiposEncontrados.length < 2) return [];

  const textoIntencion = normalizarConsultaInventario(pregunta);
  return equiposEncontrados.map((equipo) => {
    const solicitaDescripcion = /\bdescripci\w*\b/.test(textoIntencion);
    const solicitaNotas = /\b(?:nota|notas|observaci\w*)\b/.test(textoIntencion);
    const solicitaListado = /\b(?:cuant\w*|cantidad|numero|total|nombra\w*|lista\w*|enumer\w*|cuales|que\s+\w+|how\s+many|list|name)\b/.test(textoIntencion);
    const solicitaEstadoOperativo = /\b(?:operativ\w*|activ\w*|funcionando)\b/.test(textoIntencion);
    const solicitaConteo = /\b(?:cuant\w*|cantidad|numero|total)\b/.test(textoIntencion);
    const filtroPorcentaje = extraerFiltroPorcentaje(textoIntencion);
    const solicitaDetalleOperativos = /\b(?:cuales|lista\w*|enumer\w*|nombra\w*|muestra\w*|detalles?)\b/.test(textoIntencion)
      || (solicitaEstadoOperativo && !solicitaConteo && /\bque\b/.test(textoIntencion));
    const solicitaUbicacion = /\b(?:donde|ubicacion|ubicado|ubicada|kit|kits)\b/.test(textoIntencion)
      && /\b(?:que|cual|cuales|donde|est[aá]n|estan|ubicad[oa]s?)\b/.test(textoIntencion);
    const kit = textoIntencion.match(/\bkit\s*0*(\d+)\b/);
    const filtro = {
      tipo: INVENTORIES.mwd.tipo,
      'metadata_original.nombre': equipo.nombre,
    };
    if (kit) {
      filtro['metadata_original.ubicacion'] = new RegExp(`^kit\\s*0*${kit[1]}$`, 'i');
    }
    return {
      equipo: { nombre: equipo.nombre, etiqueta: equipo.nombre },
      solicitaListado,
      solicitaDescripcion,
      solicitaNotas,
      solicitaEstadoOperativo,
      solicitaDetalleOperativos,
      filtroPorcentaje,
      solicitaUbicacion,
      terminosRegistro: [],
      kit: kit?.[1] || null,
      filtro,
    };
  });
}

function esConsultaAmbiguaConteoKits(pregunta, contexto = []) {
  const preguntaNormalizada = normalizarConsultaInventario(pregunta);
  const esSeguimiento = /^(?:y|tambien|ademas|en ese caso)\b/.test(preguntaNormalizada.trim());
  const contextoRelevante = esSeguimiento && contexto.length
    ? normalizarConsultaInventario(contexto[contexto.length - 1])
    : '';
  const consulta = `${preguntaNormalizada} ${contextoRelevante}`;
  const pideConteo = /\b(?:cuant\w*|cantidad|numero|total|how\s+many)\b/.test(consulta);
  const mencionaKits = /\bkits?\b(?!\s*\d)/.test(consulta);
  const especificaCategoria = /\b(?:mwd|inventario|starlink)\b/.test(consulta);
  const mencionaEquipo = /\b(?:battery|laptop|electronic|electronico|pulser|transmiter|ed[aá]q|gamma|xgamma|herramienta|herramientas)\b/.test(consulta);
  return pideConteo && mencionaKits && !especificaCategoria && !mencionaEquipo;
}

function obtenerTerminosInventario(texto) {
  return [...new Set(normalizarConsultaInventario(texto)
    .replace(/baterias?/g, 'battery')
    .match(/[\p{L}\p{N}]+/gu) || [])]
    .filter((termino) => !PALABRAS_VACIAS_INVENTARIO.has(termino));
}

// Registros de MWD y Motores (sin embeddings) con caché corta: la ficha y el
// contenido por ubicación se consultan en cada pregunta del chat y así no se
// lee la base completa cada vez. 30 s de desfase es aceptable frente a la
// sincronización del inventario.
const CACHE_REGISTROS_MS = 30000;
let cacheRegistros = { datos: null, hasta: 0, promesa: null };

async function cargarRegistrosInventario() {
  if (cacheRegistros.datos && Date.now() < cacheRegistros.hasta) return cacheRegistros.datos;
  if (!cacheRegistros.promesa) {
    cacheRegistros.promesa = (async () => {
      await prepararColeccionesInventario();
      const proyeccion = { projection: { codigo: 1, tipo: 1, metadata_original: 1 } };
      const [mwd, motores] = await Promise.all([
        obtenerColeccionVectores('mwd').find({ tipo: INVENTORIES.mwd.tipo }, proyeccion).toArray(),
        obtenerColeccionVectores('motores').find({ tipo: INVENTORIES.motores.tipo }, proyeccion).toArray(),
      ]);
      cacheRegistros = { datos: { mwd, motores }, hasta: Date.now() + CACHE_REGISTROS_MS, promesa: null };
      return cacheRegistros.datos;
    })().catch((error) => {
      cacheRegistros.promesa = null;
      throw error;
    });
  }
  return cacheRegistros.promesa;
}

// ============================================================
// FICHA DE UNA HERRAMIENTA POR SU IDENTIFICADOR
// ============================================================
// "Información de la laptop 1H85041ZKZ", "batería 656", "motor #476": si la
// pregunta trae un identificador que coincide EXACTAMENTE con un equipo del
// inventario, se responde con una ficha fija (siempre los mismos campos y en
// el mismo orden) en lugar de dejar que el modelo la redacte.
//   - MWD: tool_id (3 o más caracteres, con algún dígito; también sin ceros
//     iniciales: "656" encuentra "0656").
//   - Motores: número de serie (con o sin "#").
function normalizarIdentificador(valor) {
  return String(valor || '').trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '');
}

async function buscarFichasPorIdentificador(pregunta) {
  const texto = String(pregunta || '');
  const tokens = texto.match(/#?[\p{L}\p{N}][\p{L}\p{N}\-/]*/gu) || [];
  // También pares seguidos ("TMXD 1002"), porque algunos códigos llevan espacio.
  const pares = tokens.slice(1).map((token, i) => `${tokens[i]}${token}`);
  const candidatos = new Set(
    [...tokens, ...pares]
      .filter((token) => /\d/.test(token) && token.replace(/^#/, '').length >= 3)
      .map(normalizarIdentificador)
  );
  if (!candidatos.size) return [];

  const { mwd, motores } = await cargarRegistrosInventario();

  const fichas = [];
  for (const registro of mwd) {
    const metadata = registro.metadata_original || {};
    const identificador = normalizarIdentificador(metadata.tool_id);
    const sinCeros = /^\d+$/.test(identificador) ? (identificador.replace(/^0+/, '') || '0') : identificador;
    if (identificador && (candidatos.has(identificador) || candidatos.has(sinCeros))) {
      fichas.push({ inventario: 'mwd', registro });
    }
  }
  for (const registro of motores) {
    const metadata = registro.metadata_original || {};
    const serie = normalizarIdentificador(metadata.serial_number);
    if (serie && candidatos.has(serie)) {
      fichas.push({ inventario: 'motores', registro });
    }
  }
  return fichas.slice(0, 5);
}

// ============================================================
// CONTENIDO DE UN KIT O UBICACIÓN COMPLETA
// ============================================================
// "¿Qué hay en el Kit 03?", "equipos en Telemetrix", "qué tiene el Rack #04":
// se busca el nombre de alguna ubicación REAL del inventario (MWD o Motores)
// dentro de la pregunta y se devuelven todos sus registros, sin embeddings ni
// modelo. Las ubicaciones se comparan sin tildes, sin "#" ni ceros a la
// izquierda ("Rack #01" = "rack 1", "Kit 03" = "kit 3").
function tokensUbicacion(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .match(/[a-z0-9]+/g)
    ?.map((token) => (/^\d+$/.test(token) ? String(Number(token)) : token))
    .filter((token) => token !== 'de')
    || [];
}

function contieneSecuencia(tokens, buscados) {
  if (!buscados.length || buscados.length > tokens.length) return false;
  for (let i = 0; i <= tokens.length - buscados.length; i += 1) {
    if (buscados.every((token, j) => tokens[i + j] === token)) return true;
  }
  return false;
}

async function buscarPorUbicacion(pregunta) {
  const tokensPregunta = tokensUbicacion(pregunta);
  if (!tokensPregunta.length) return null;

  const { mwd, motores } = await cargarRegistrosInventario();
  const ubicacionDe = (inventario, registro) => {
    const metadata = registro.metadata_original || {};
    return String((inventario === 'mwd' ? metadata.location || metadata.ubicacion : metadata.ubicacion) || '').trim();
  };

  // Se elige la ubicación más específica que aparece en la pregunta (la de
  // más palabras: "Rack motores" antes que un posible "Rack").
  const ubicaciones = new Map();
  for (const [inventario, registros] of [['mwd', mwd], ['motores', motores]]) {
    for (const registro of registros) {
      const ubicacion = ubicacionDe(inventario, registro);
      if (!ubicacion) continue;
      const clave = `${inventario}|${tokensUbicacion(ubicacion).join(' ')}`;
      if (!ubicaciones.has(clave)) ubicaciones.set(clave, { inventario, ubicacion, tokens: tokensUbicacion(ubicacion), registros: [] });
      ubicaciones.get(clave).registros.push(registro);
    }
  }
  const coincidencias = [...ubicaciones.values()]
    .filter(({ tokens }) => contieneSecuencia(tokensPregunta, tokens))
    .sort((a, b) => b.tokens.length - a.tokens.length);
  if (!coincidencias.length) return null;
  const masLarga = coincidencias[0].tokens.length;
  return coincidencias.filter(({ tokens }) => tokens.length === masLarga);
}

async function buscarInventarioPorTexto(pregunta) {
  await prepararColeccionesInventario();
  const terminos = obtenerTerminosInventario(pregunta);
  if (!terminos.length) return [];

  const resultados = [];
  const porInventario = await Promise.all(Object.entries(INVENTORIES).map(([key, inventario]) => (
    obtenerColeccionVectores(key).find({ tipo: inventario.tipo }, SIN_VECTOR).toArray()
  )));
  for (const documentos of porInventario) {
    for (const documento of documentos) {
      const texto = obtenerTerminosInventario([
        documento.metadata_original?.nombre,
        documento.metadata_original?.ubicacion,
        ...Object.values(documento.metadata_original || {}),
        documento.texto_plano,
      ].filter(Boolean).join(' '));
      const encontrados = terminos.filter((termino) => texto.includes(termino));
      if (!encontrados.length) continue;
      resultados.push({
        ...documento,
        score: 0.56 + (encontrados.length / terminos.length) * 0.44,
      });
    }
  }
  return resultados
    .sort((a, b) => b.score - a.score)
    .slice(0, VECTOR_LIMIT);
}

// Totales e índice vectorial de cada inventario, en caché 60 s: antes eran
// 2 countDocuments + 2 listSearchIndexes por cada pregunta.
const DISPONIBILIDAD_TTL_MS = 60 * 1000;
let disponibilidadCache = null;

// Sin índice vectorial en Atlas, la búsqueda compara la pregunta con todos los
// registros. Antes se descargaban en cada pregunta (~1–1,5 s); como son pocos,
// se guardan 5 minutos en memoria y se renuevan al terminar una sincronización.
const VECTORES_TTL_MS = 5 * 60 * 1000;
const vectoresEnMemoria = new Map();

async function obtenerVectoresEnMemoria(key, inventario, collection) {
  const cache = vectoresEnMemoria.get(key);
  if (cache && cache.expira > Date.now()) return cache.promesa;
  const promesa = collection.find({ tipo: inventario.tipo, embedding: { $exists: true } })
    .limit(4000)
    .toArray();
  vectoresEnMemoria.set(key, { promesa, expira: Date.now() + VECTORES_TTL_MS });
  promesa.catch(() => vectoresEnMemoria.delete(key));
  return promesa;
}

async function obtenerDisponibilidadInventarios() {
  if (disponibilidadCache && disponibilidadCache.expira > Date.now()) return disponibilidadCache.valor;
  const valor = await Promise.all(Object.entries(INVENTORIES).map(async ([key, inventario]) => {
    const collection = obtenerColeccionVectores(key);
    const total = await collection.countDocuments({ tipo: inventario.tipo });
    let indiceDisponible = false;
    if (total) {
      try {
        const indices = await collection.listSearchIndexes().toArray();
        indiceDisponible = indices.some((indice) => indice.name === VECTOR_INDEXES[key]);
      } catch (error) {
        console.warn(`[INVENTARIO] No se pudo consultar el índice de ${key}; se utilizará búsqueda en memoria: ${error.message}`);
      }
    }
    return { key, inventario, collection, total, indiceDisponible };
  }));
  disponibilidadCache = { valor, expira: Date.now() + DISPONIBILIDAD_TTL_MS };
  return valor;
}

async function buscarInventario(pregunta, consultaClasificada = null) {
  await prepararColeccionesInventario();
  const consultaEquipo = consultaClasificada || await clasificarConsultaEquipoMWD(pregunta);
  if (consultaEquipo?.solicitaListado || consultaEquipo?.solicitaDescripcion || consultaEquipo?.solicitaNotas) {
    let documentos = await obtenerColeccionVectores('mwd')
      .find(consultaEquipo.filtro, SIN_VECTOR)
      .toArray();
    if (consultaEquipo.terminosRegistro?.length) {
      documentos = documentos.filter((documento) => {
        const textoRegistro = normalizarConsultaInventario([
          documento.texto_plano,
          ...Object.values(documento.metadata_original || {}),
        ].filter(Boolean).join(' '));
        return consultaEquipo.terminosRegistro.every((termino) => textoRegistro.includes(termino));
      });
    }
    // Ubicación nombrada en la pregunta ("baterías en Telemetrix"): antes se
    // ignoraba y se contaban las de todas las ubicaciones. El kit ya viene
    // filtrado desde el clasificador.
    if (!consultaEquipo.kit) {
      const lugares = ((await buscarPorUbicacion(pregunta)) || []).filter(({ inventario }) => inventario === 'mwd');
      if (lugares.length) {
        const claves = new Set(lugares.map(({ tokens }) => tokens.join(' ')));
        documentos = documentos.filter((documento) => claves.has(
          tokensUbicacion(documento.metadata_original?.location || documento.metadata_original?.ubicacion).join(' ')
        ));
        consultaEquipo.ubicacionFiltrada = lugares.map(({ ubicacion }) => ubicacion).join(' y ');
      }
    }
    if (consultaEquipo.filtroPorcentaje) {
      const { operador, valor } = consultaEquipo.filtroPorcentaje;
      documentos = documentos.filter((documento) => {
        const porcentaje = obtenerPorcentajeInventario(documento.metadata_original);
        if (porcentaje === null) return false;
        if (operador === 'gt') return porcentaje > valor;
        if (operador === 'gte') return porcentaje >= valor;
        if (operador === 'lt') return porcentaje < valor;
        return porcentaje <= valor;
      });
    }
    if (consultaEquipo.solicitaEstadoOperativo) {
      documentos = documentos.filter((documento) =>
        coincideEstadoOperativo(documento.metadata_original)
      );
    }
    return documentos
      .map((documento) => ({ ...documento, score: 1 }))
      .sort((a, b) => String(a.codigo).localeCompare(String(b.codigo), undefined, { numeric: true }));
  }

  const [disponibles, queryVector] = await Promise.all([
    obtenerDisponibilidadInventarios(),
    generarEmbeddingConsulta(pregunta),
  ]);
  if (disponibles.every(({ total }) => total === 0)) return [];

  const resultados = await Promise.all(disponibles.map(async ({ key, inventario, collection, total, indiceDisponible }) => {
    if (!total) return [];

    if (indiceDisponible) {
      try {
        return await collection.aggregate([
          {
            $vectorSearch: {
              index: VECTOR_INDEXES[key],
              path: 'embedding',
              queryVector,
              numCandidates: Math.max(50, VECTOR_LIMIT * 10),
              limit: VECTOR_LIMIT,
            },
          },
          {
            $project: {
              tipo: 1,
              codigo: 1,
              texto_plano: 1,
              metadata_original: 1,
              score: { $meta: 'vectorSearchScore' },
            },
          },
        ]).toArray();
      } catch (error) {
        console.warn(`[INVENTARIO] Falló Atlas Vector Search para ${key}; se utilizará búsqueda en memoria: ${error.message}`);
      }
    }

    if (total > 4000) {
      console.warn(`[INVENTARIO] No hay índice Atlas para ${key}; búsqueda en memoria limitada a 4000 de ${total} registros.`);
    }
    const documentos = await obtenerVectoresEnMemoria(key, inventario, collection);
    return documentos
      .map((documento) => ({ ...documento, score: similitudCoseno(queryVector, documento.embedding) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, VECTOR_LIMIT);
  }));

  return resultados.flat().sort((a, b) => b.score - a.score).slice(0, VECTOR_LIMIT);
}

async function buscarHerramientas(kits = []) {
  if (!Array.isArray(kits) || kits.some((kit) => !/^\d+$/.test(String(kit)))) {
    throw new Error('La lista de kits debe contener únicamente números.');
  }
  await prepararColeccionesInventario();
  const filtro = { tipo: INVENTORIES.mwd.tipo };
  if (kits.length) {
    filtro.$or = kits.map((kit) => ({
      'metadata_original.ubicacion': new RegExp(`^kit\\s*0*${kit}$`, 'i'),
    }));
  }
  return obtenerColeccionVectores('mwd').find(filtro, SIN_VECTOR).toArray();
}

async function buscarMotoresPorInspeccion(estado = null) {
  if (estado !== null && !['con', 'sin'].includes(estado)) {
    throw new Error('El estado de inspección debe ser "con" o "sin".');
  }
  await prepararColeccionesInventario();
  const filtro = { tipo: INVENTORIES.motores.tipo };
  if (estado) {
    const condicion = estado === 'con' ? 'CON' : 'SIN';
    filtro.$or = [
      {
        'metadata_original.inspeccion': {
          $regex: `^\\s*${condicion}\\s+INSPECCION$`,
          $options: 'i',
        },
      },
      {
        'metadata_original.observaciones': {
          $regex: `^\\s*(?:INSPECCI[OÓ]N\\s+)?${condicion}\\s+INSPECCION(?:\\s*;|$)`,
          $options: 'i',
        },
      },
    ];
  } else {
    filtro.$or = [
      { 'metadata_original.inspeccion': { $type: 'string', $ne: '' } },
      {
        'metadata_original.observaciones': {
          $regex: '^\\s*(?:INSPECCI[OÓ]N\\s+)?(?:CON|SIN)\\s+INSPECCION(?:\\s*;|$)',
          $options: 'i',
        },
      },
    ];
  }
  return obtenerColeccionVectores('motores')
    .find(filtro, SIN_VECTOR)
    .sort({ codigo: 1 })
    .toArray();
}

async function buscarMotoresPorFechaRegistro(pregunta) {
  await prepararColeccionesInventario();
  const terminosIgnorados = new Set([
    'a', 'al', 'con', 'cual', 'cuando', 'de', 'del', 'el', 'en', 'es',
    'equipo', 'equipos', 'este', 'fue', 'la', 'las', 'los', 'motor',
    'motores', 'para', 'por', 'que', 'registro', 'registrado', 'registrada',
    'registraron', 'registrarse', 'se', 'su', 'sus', 'una', 'un',
    'fecha', 'exacta', 'exacto', 'dia', 'dias', 'dame', 'indica', 'muestra',
  ]);
  const textoNormalizado = (valor) => String(valor || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const terminos = textoNormalizado(pregunta)
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((termino) => !terminosIgnorados.has(termino)
      && (termino.length > 2 || /^\d{3,}$/.test(termino))) || [];
  if (!terminos.length) return null;

  const documentos = await obtenerColeccionVectores('motores')
    .find({
      tipo: INVENTORIES.motores.tipo,
      'metadata_original.fecha_registro': { $exists: true, $ne: '' },
    }, SIN_VECTOR)
    .toArray();
  return documentos.filter((documento) => {
    const textoRegistro = textoNormalizado([
      documento.texto_plano,
      ...Object.values(documento.metadata_original || {}),
    ].join(' '));
    return terminos.every((termino) => textoRegistro.includes(termino));
  }).sort((a, b) => String(a.codigo).localeCompare(String(b.codigo), undefined, { numeric: true }));
}

function extraerFechaInspeccion(texto) {
  const coincidencia = String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .match(/\bfecha\s+(?:de\s+)?inspeccion\b\s*[:.-]?\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})/i);
  if (!coincidencia) return null;
  const [, diaTexto, mesTexto, anioTexto] = coincidencia;
  const dia = Number(diaTexto);
  const mes = Number(mesTexto);
  const anio = Number(anioTexto);
  const fecha = new Date(Date.UTC(anio, mes - 1, dia));
  if (
    fecha.getUTCFullYear() !== anio
    || fecha.getUTCMonth() !== mes - 1
    || fecha.getUTCDate() !== dia
  ) return null;
  return {
    fecha,
    fechaTexto: `${diaTexto.padStart(2, '0')}-${mesTexto.padStart(2, '0')}-${anioTexto}`,
  };
}

async function buscarUltimaInspeccionMotores() {
  await prepararColeccionesInventario();
  const documentos = await obtenerColeccionVectores('motores')
    .find({ tipo: INVENTORIES.motores.tipo }, SIN_VECTOR)
    .toArray();
  const inspecciones = documentos.flatMap((documento) => {
    const metadata = documento.metadata_original || {};
    const fechaInspeccion = extraerFechaInspeccion(metadata.fecha_inspeccion)
      || extraerFechaInspeccion(metadata.observaciones);
    return fechaInspeccion ? [{ documento, ...fechaInspeccion }] : [];
  });
  if (!inspecciones.length) return [];

  const fechaMasReciente = Math.max(...inspecciones.map(({ fecha }) => fecha.getTime()));
  return inspecciones
    .filter(({ fecha }) => fecha.getTime() === fechaMasReciente)
    .sort((a, b) => String(a.documento.codigo).localeCompare(String(b.documento.codigo), undefined, { numeric: true }));
}

// ------------------------------------------------------------
// CONSULTAS EXACTAS DEL INVENTARIO DE MOTORES
// ------------------------------------------------------------
// Igual que en MWD, los conteos y listados ("¿cuántos motores tenemos?") se
// resuelven leyendo los registros sincronizados, sin embeddings ni Gemini:
// la respuesta es exacta y tarda milisegundos.

// Palabras en español o variantes que el personal usa para cada tipo de equipo
// (campo metadata_original.nombre del inventario de Motores).
const SINONIMOS_TIPO_MOTOR = {
  MOTOR: ['motor', 'pdm'],
  STATOR: ['stator', 'estator'],
  ROTOR: ['rotor'],
  STB: ['stb', 'estabilizador'],
  JAR: ['jar', 'martillo'],
  'X-OVER': ['x over', 'xover', 'crossover', 'cross over'],
  REPUESTO: ['repuesto'],
};

// Singular sencillo para el español y el inglés del inventario:
// motores -> motor, estabilizadores -> estabilizador, jars -> jar, ubhos -> ubho.
function terminosMotor(texto) {
  return (normalizarConsultaInventario(texto).match(/[\p{L}\p{N}]+/gu) || [])
    .map((termino) => {
      if (/(?:or|on)es$/.test(termino)) return termino.slice(0, -2);
      if (termino.length > 2 && termino.endsWith('s') && !termino.endsWith('ss')) return termino.slice(0, -1);
      return termino;
    });
}

let tiposMotorEnCache = [];
let cacheTiposMotorExpira = 0;

async function obtenerTiposMotor() {
  if (cacheTiposMotorExpira > Date.now()) return tiposMotorEnCache;
  // Solo lectura: si la colección aún no existe, distinct devuelve [] y la
  // consulta sigue por el RAG normal. No se llama a prepararColeccionesInventario
  // porque sus listCollections añaden ~0,5 s a cada mensaje del chat.
  const nombres = await obtenerColeccionVectores('motores').distinct(
    'metadata_original.nombre',
    { tipo: INVENTORIES.motores.tipo, 'metadata_original.nombre': { $type: 'string', $ne: '' } }
  );
  tiposMotorEnCache = nombres
    .map((nombre) => String(nombre).trim())
    .filter(Boolean)
    .map((nombre) => ({
      nombre,
      variantes: [
        terminosMotor(nombre),
        ...(SINONIMOS_TIPO_MOTOR[nombre.toUpperCase()] || []).map(terminosMotor),
      ].filter((terminos) => terminos.length),
    }))
    .filter((tipo) => tipo.variantes.length);
  cacheTiposMotorExpira = Date.now() + 60 * 1000;
  return tiposMotorEnCache;
}

// Antes se llamaba igual que la función de arriba y, por el hoisting, la
// reemplazaba en todo el archivo (incluida la búsqueda por ubicación).
function contieneSecuenciaTerminos(terminosConsulta, terminos) {
  return terminosConsulta.some((_, inicio) => (
    terminos.every((termino, indice) => terminosConsulta[inicio + indice] === termino)
  ));
}

/**
 * Devuelve la consulta clasificada si la pregunta pide contar o listar un tipo
 * de equipo del inventario de Motores (o el inventario completo); si no, null.
 */
async function clasificarConsultaMotores(pregunta) {
  if (esPreguntaDeDocumentacion(pregunta)) return null;
  const texto = normalizarConsultaInventario(pregunta);
  const pideConteo = /\b(?:cuant\w*|cantidad|numero|total|how\s+many)\b/.test(texto);
  const pideListado = /\b(?:cuales|lista\w*|enumer\w*|nombra\w*|muestra\w*|detall\w*)\b/.test(texto);
  if (!pideConteo && !pideListado) return null;

  // "inventario de motores" o "rack motores" nombran el inventario o el lugar,
  // no el tipo MOTOR; se quitan antes de buscar el tipo pedido.
  const sinInventario = texto
    .replace(/\binventario\s+de\s+motores\b/g, ' inventariomotores ')
    .replace(/\brack\s+(?:de\s+)?motores\b/g, ' ');
  const terminos = terminosMotor(sinInventario);
  const tipos = await obtenerTiposMotor();
  const encontrados = tipos
    .filter((tipo) => tipo.variantes.some((variante) => contieneSecuenciaTerminos(terminos, variante)))
    .sort((a, b) => Math.max(...b.variantes.map((v) => v.length)) - Math.max(...a.variantes.map((v) => v.length)));

  const inventarioCompleto = !encontrados.length
    && /\binventariomotores\b/.test(sinInventario)
    && /\b(?:equipo|equipos|registro|registros|herramienta|herramientas|item|items)\b/.test(sinInventario);
  if (!encontrados.length && !inventarioCompleto) return null;

  const seccion = /\b(?:12[.,]25|12\s+1\/4)\b/.test(texto)
    ? '12,25'
    : /\b(?:8[.,]5|8\s+1\/2)\b/.test(texto)
      ? '8,5'
      : null;
  const estado = /\binoperativ\w*\b/.test(texto)
    ? 'INOPERATIVO'
    : /\boperativ\w*\b/.test(texto)
      ? 'OPERATIVO'
      : null;

  return {
    tipos: encontrados.map((tipo) => tipo.nombre),
    inventarioCompleto,
    seccion,
    estado,
    pideListado,
  };
}

async function buscarEquiposMotores({ tipos = [], seccion = null, estado = null } = {}) {
  const filtro = { tipo: INVENTORIES.motores.tipo };
  if (tipos.length) filtro['metadata_original.nombre'] = { $in: tipos };
  if (seccion) filtro['metadata_original.seccion'] = seccion;
  if (estado) filtro['metadata_original.estado'] = estado;
  const documentos = await obtenerColeccionVectores('motores')
    .find(filtro, { projection: { embedding: 0 } })
    .toArray();
  return documentos.sort((a, b) => String(a.codigo)
    .localeCompare(String(b.codigo), undefined, { numeric: true }));
}

/**
 * Identificador que se muestra al usuario para un registro de inventario.
 * Nunca es la clave interna `codigo` (id de MySQL), que no aporta nada:
 *   - MWD: el Tool ID.
 *   - Motores: el número de serie; si falta, la descripción o el tipo.
 */
function identificadorVisible(registro, inventario = null) {
  const m = registro?.metadata_original || {};
  const esMwd = inventario ? inventario === 'mwd' : registro?.tipo === INVENTORIES.mwd.tipo;
  if (esMwd) {
    const toolId = normalizarValor(m.tool_id);
    if (toolId && !/^(?:na|n\/a|sin-tool-id)$/i.test(toolId)) return toolId;
    return `${m.tool_type || m.nombre || 'Herramienta'} sin Tool ID`;
  }
  if (m.serial_number) return `Serie ${m.serial_number}`;
  return m.descripcion || m.nombre || 'Equipo sin serie';
}

// Versión del servicio limitada a los inventarios que el rol puede ver.
// El chat la crea en cada consulta: las búsquedas descartan los registros de
// un inventario sin permiso y los clasificadores no reconocen sus consultas,
// así que ningún dato de ese inventario llega a la respuesta ni al modelo.
function crearAccesoInventario({ mwd = true, motores = true } = {}) {
  if (mwd && motores) return module.exports;
  const tiposPermitidos = new Set([mwd && INVENTORIES.mwd.tipo, motores && INVENTORIES.motores.tipo].filter(Boolean));
  const inventarioPermitido = (inventario) => (inventario === 'mwd' ? mwd : motores);
  const filtrarDocumentos = (lista) => (Array.isArray(lista) ? lista.filter((documento) => tiposPermitidos.has(documento?.tipo)) : lista);
  const vacio = async () => [];
  return {
    ...module.exports,
    buscarInventario: async (...args) => filtrarDocumentos(await buscarInventario(...args)),
    buscarInventarioPorTexto: async (...args) => filtrarDocumentos(await buscarInventarioPorTexto(...args)),
    buscarFichasPorIdentificador: async (...args) => (await buscarFichasPorIdentificador(...args))
      .filter(({ inventario }) => inventarioPermitido(inventario)),
    buscarPorUbicacion: async (...args) => {
      const lugares = (await buscarPorUbicacion(...args) || []).filter(({ inventario }) => inventarioPermitido(inventario));
      return lugares.length ? lugares : null;
    },
    buscarHerramientas: mwd ? buscarHerramientas : vacio,
    clasificarConsultaEquipoMWD: mwd ? clasificarConsultaEquipoMWD : async () => null,
    clasificarConsultasEquipoMWD: mwd ? clasificarConsultasEquipoMWD : vacio,
    // El conteo ambiguo de "kits" compara Starlink con ubicaciones MWD.
    esConsultaAmbiguaConteoKits: mwd ? esConsultaAmbiguaConteoKits : () => false,
    clasificarConsultaMotores: motores ? clasificarConsultaMotores : async () => null,
    buscarEquiposMotores: motores ? buscarEquiposMotores : vacio,
    buscarMotoresPorInspeccion: motores ? buscarMotoresPorInspeccion : vacio,
    buscarMotoresPorFechaRegistro: motores ? buscarMotoresPorFechaRegistro : vacio,
    buscarUltimaInspeccionMotores: motores ? buscarUltimaInspeccionMotores : vacio,
  };
}

module.exports = {
  crearAccesoInventario,
  identificadorVisible,
  clasificarConsultaMotores,
  buscarEquiposMotores,
  iniciarSincronizacion,
  obtenerEstados,
  buscarInventario,
  obtenerPorcentajeInventario,
  buscarHerramientas,
  buscarMotoresPorInspeccion,
  buscarMotoresPorFechaRegistro,
  buscarUltimaInspeccionMotores,
  buscarInventarioPorTexto,
  buscarFichasPorIdentificador,
  buscarPorUbicacion,
  clasificarConsultaEquipoMWD,
  clasificarConsultasEquipoMWD,
  esConsultaAmbiguaConteoKits,
  esPreguntaDeDocumentacion,
};
