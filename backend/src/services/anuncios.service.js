/**
 * anuncios.service.js
 *
 * Anuncios internos (QHSE, operaciones, RR. HH., capacitaciones...). Todos los
 * usuarios activos los ven; solo el Administrador y los roles con el módulo
 * "anuncios" activado los publican, editan o quitan.
 *
 * Cada anuncio es una imagen (la pieza gráfica que ya prepara el área) más
 * unos campos que permiten buscarlo y ordenarlo. Esos campos los puede
 * rellenar Gemini leyendo la imagen (`analizarImagen`); quien publica los
 * revisa y corrige antes de guardar, o los escribe a mano.
 *
 * Datos en MongoDB: `anuncios` (campos) y `anuncios_imagenes` (la imagen en
 * binario, aparte para que listar no cargue las imágenes).
 */

const { ObjectId, Binary } = require('mongodb');
const log = require('../utils/logger');
const { getDB } = require('../db/mongodb');
const { obtenerClavesGemini } = require('../utils/gemini');

const COLECCION = 'anuncios';
const COLECCION_IMAGENES = 'anuncios_imagenes';

const CATEGORIAS = ['qhse', 'operaciones', 'rrhh', 'capacitacion', 'evento', 'general'];
const PRIORIDADES = ['normal', 'importante'];
const TITULO = { min: 3, max: 120 };
const RESUMEN_MAX = 1500;
const MAX_BYTES_IMAGEN = 5 * 1024 * 1024;

// Se reconoce el formato por su contenido, no por lo que diga el navegador.
const FORMATOS = {
  'image/webp': (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
};

// Mismo orden de modelos que el lector de documentos (se puede cambiar con
// GEMINI_ANUNCIOS_MODELOS).
const MODELOS_POR_DEFECTO = ['gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash'];
const TIEMPO_LIMITE_MS = 45000;

let preparado = null;

const coleccion = () => getDB().collection(COLECCION);
const coleccionImagenes = () => getDB().collection(COLECCION_IMAGENES);

function asegurarPreparado() {
  if (!preparado) {
    preparado = Promise.all([
      coleccion().createIndex({ creadoEn: -1 }),
      coleccion().createIndex({ vigenteHasta: 1 }),
      coleccion().createIndex({ estado: 1, creadoEn: 1 }),
      coleccion().createIndex({ 'autor.uid': 1, estado: 1 }),
      coleccionImagenes().createIndex({ anuncioId: 1 }, { unique: true }),
    ]).catch((error) => {
      preparado = null;
      log.warn('[ANUNCIOS] No se pudo preparar la colección:', error.message);
    });
  }
  return preparado;
}

// Fecha de hoy en Perú (YYYY-MM-DD): la vigencia se compara por día.
function hoyLima() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date());
}

function detectarFormato(buffer) {
  return Object.keys(FORMATOS).find((mime) => FORMATOS[mime](buffer)) || null;
}

const texto = (valor, max) => String(valor ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const textoLargo = (valor, max) => String(valor ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

function fechaValida(valor) {
  const limpia = String(valor ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(limpia)) return null;
  const fecha = new Date(`${limpia}T12:00:00Z`);
  return Number.isNaN(fecha.getTime()) || fecha.toISOString().slice(0, 10) !== limpia ? null : limpia;
}

// Limpia los campos que llegan del formulario (o de la IA).
function limpiarCampos(datos = {}) {
  return {
    titulo: texto(datos.titulo, TITULO.max),
    resumen: textoLargo(datos.resumen, RESUMEN_MAX),
    categoria: CATEGORIAS.includes(datos.categoria) ? datos.categoria : 'general',
    prioridad: PRIORIDADES.includes(datos.prioridad) ? datos.prioridad : 'normal',
    fechaEvento: fechaValida(datos.fechaEvento),
    vigenteHasta: fechaValida(datos.vigenteHasta),
  };
}

function validarCampos(campos) {
  if (campos.titulo.length < TITULO.min) return `El título debe tener al menos ${TITULO.min} caracteres.`;
  return null;
}

// Estados de un anuncio. Los anuncios anteriores a la aprobación no tienen
// `estado` y cuentan como publicados.
const ESTADOS = ['pendiente', 'publicado', 'rechazado'];
const FILTRO_PUBLICADO = { estado: { $in: ['publicado', null] } };
const estadoDe = (documento) => (ESTADOS.includes(documento.estado) ? documento.estado : 'publicado');
const MOTIVO_MAX = 300;

// `uidActual` marca si el anuncio es de quien lo pide (para sus propuestas).
function aPublico(documento, uidActual = null) {
  return {
    id: String(documento._id),
    titulo: documento.titulo,
    resumen: documento.resumen || '',
    categoria: documento.categoria,
    prioridad: documento.prioridad,
    fechaEvento: documento.fechaEvento || null,
    vigenteHasta: documento.vigenteHasta || null,
    autor: documento.autor?.nombre || '',
    propio: Boolean(uidActual && documento.autor?.uid === uidActual),
    estado: estadoDe(documento),
    motivoRechazo: documento.motivoRechazo || '',
    revisadoPor: documento.revisadoPor?.nombre || '',
    creadoEn: documento.creadoEn,
    publicadoEn: documento.publicadoEn || documento.creadoEn,
    actualizadoEn: documento.actualizadoEn || null,
    imagenVersion: documento.imagenVersion || 0,
    vigente: !documento.vigenteHasta || documento.vigenteHasta >= hoyLima(),
  };
}

function idValido(id) {
  return ObjectId.isValid(String(id)) ? new ObjectId(String(id)) : null;
}

// Anuncios publicados, los importantes primero y luego los más recientes.
// Los vencidos solo se incluyen para quien los gestiona.
async function listar({ incluirVencidos = false, uid = null } = {}) {
  await asegurarPreparado();
  const filtro = incluirVencidos
    ? FILTRO_PUBLICADO
    : { $and: [FILTRO_PUBLICADO, { $or: [{ vigenteHasta: null }, { vigenteHasta: { $gte: hoyLima() } }] }] };
  const documentos = await coleccion().find(filtro).sort({ publicadoEn: -1, creadoEn: -1 }).limit(200).toArray();
  return documentos
    .map((documento) => aPublico(documento, uid))
    .sort((a, b) => (b.vigente - a.vigente) || ((b.prioridad === 'importante') - (a.prioridad === 'importante')));
}

// Propuestas que esperan aprobación, las más antiguas primero.
async function listarPendientes(uid = null) {
  await asegurarPreparado();
  const documentos = await coleccion().find({ estado: 'pendiente' }).sort({ creadoEn: 1 }).limit(100).toArray();
  return documentos.map((documento) => aPublico(documento, uid));
}

// Propuestas de un usuario que aún no se publicaron (en revisión o rechazadas).
async function listarDeAutor(uid) {
  await asegurarPreparado();
  const documentos = await coleccion()
    .find({ 'autor.uid': uid, estado: { $in: ['pendiente', 'rechazado'] } })
    .sort({ creadoEn: -1 }).limit(50).toArray();
  return documentos.map((documento) => aPublico(documento, uid));
}

// Documento tal como está guardado, para revisar permisos en las rutas.
async function obtener(id) {
  const _id = idValido(id);
  if (!_id) return null;
  const documento = await coleccion().findOne({ _id });
  return documento ? { ...documento, estado: estadoDe(documento) } : null;
}

function validarImagen(archivo) {
  if (!archivo?.buffer?.length) return { error: 'Adjunta la imagen del anuncio.' };
  if (archivo.buffer.length > MAX_BYTES_IMAGEN) return { error: 'La imagen debe pesar menos de 5 MB.' };
  const mime = detectarFormato(archivo.buffer);
  if (!mime) return { error: 'La imagen debe ser JPG, PNG o WebP.' };
  return { mime };
}

async function crear({ datos, archivo, autor, publicar = false }) {
  await asegurarPreparado();
  const campos = limpiarCampos(datos);
  const errorCampos = validarCampos(campos);
  if (errorCampos) return { ok: false, estado: 400, error: errorCampos };
  const { mime, error } = validarImagen(archivo);
  if (error) return { ok: false, estado: 400, error };

  const ahora = new Date();
  const documento = {
    ...campos,
    autor: { uid: autor.uid, nombre: autor.nombre || '' },
    creadoEn: ahora,
    imagenVersion: ahora.getTime(),
    analizadoPorIA: datos.analizadoPorIA === true || datos.analizadoPorIA === 'true',
    // Quien puede aprobar publica directo; el resto queda en revisión.
    estado: publicar ? 'publicado' : 'pendiente',
    ...(publicar ? { publicadoEn: ahora, revisadoPor: { uid: autor.uid, nombre: autor.nombre || '' } } : {}),
  };
  const { insertedId } = await coleccion().insertOne(documento);
  try {
    await coleccionImagenes().insertOne({ anuncioId: insertedId, mime, datos: new Binary(archivo.buffer) });
  } catch (errorImagen) {
    await coleccion().deleteOne({ _id: insertedId });
    throw errorImagen;
  }
  return { ok: true, anuncio: aPublico({ ...documento, _id: insertedId }, autor.uid) };
}

// Cambia los campos y, si llega una imagen nueva, la reemplaza. Con
// `reenviar`, una propuesta rechazada (o editada por su autor) vuelve a
// revisión.
async function actualizar(id, { datos, archivo, reenviar = false, uid = null }) {
  const _id = idValido(id);
  if (!_id) return { ok: false, estado: 404, error: 'No se encontró el anuncio.' };
  const campos = limpiarCampos(datos);
  const errorCampos = validarCampos(campos);
  if (errorCampos) return { ok: false, estado: 400, error: errorCampos };

  const cambios = { ...campos, actualizadoEn: new Date(), ...(reenviar ? { estado: 'pendiente', motivoRechazo: '' } : {}) };
  if (archivo?.buffer?.length) {
    const { mime, error } = validarImagen(archivo);
    if (error) return { ok: false, estado: 400, error };
    await coleccionImagenes().updateOne({ anuncioId: _id }, { $set: { mime, datos: new Binary(archivo.buffer) } }, { upsert: true });
    cambios.imagenVersion = Date.now();
  }
  const resultado = await coleccion().findOneAndUpdate({ _id }, { $set: cambios }, { returnDocument: 'after' });
  const documento = resultado?.value !== undefined ? resultado.value : resultado;
  if (!documento) return { ok: false, estado: 404, error: 'No se encontró el anuncio.' };
  return { ok: true, anuncio: aPublico(documento, uid) };
}

async function eliminar(id) {
  const _id = idValido(id);
  if (!_id) return { ok: false, estado: 404, error: 'No se encontró el anuncio.' };
  const { deletedCount } = await coleccion().deleteOne({ _id });
  if (!deletedCount) return { ok: false, estado: 404, error: 'No se encontró el anuncio.' };
  await coleccionImagenes().deleteOne({ anuncioId: _id });
  return { ok: true };
}

// Aprueba (publica) o rechaza una propuesta pendiente.
async function revisar(id, { aprobar, revisor, motivo = '' }) {
  const _id = idValido(id);
  if (!_id) return { ok: false, estado: 404, error: 'No se encontró el anuncio.' };
  const motivoLimpio = texto(motivo, MOTIVO_MAX);
  if (!aprobar && motivoLimpio.length < 5) return { ok: false, estado: 400, error: 'Indica el motivo del rechazo (al menos 5 caracteres).' };
  const ahora = new Date();
  const cambios = aprobar
    ? { estado: 'publicado', publicadoEn: ahora, motivoRechazo: '' }
    : { estado: 'rechazado', motivoRechazo: motivoLimpio };
  const resultado = await coleccion().findOneAndUpdate(
    { _id, estado: 'pendiente' },
    { $set: { ...cambios, revisadoPor: { uid: revisor.uid, nombre: revisor.nombre || '' }, revisadoEn: ahora } },
    { returnDocument: 'after' },
  );
  const documento = resultado?.value !== undefined ? resultado.value : resultado;
  if (!documento) return { ok: false, estado: 409, error: 'Este anuncio ya no está pendiente de revisión.' };
  return { ok: true, anuncio: aPublico(documento), autorUid: documento.autor?.uid || null };
}

async function obtenerImagen(id) {
  const _id = idValido(id);
  if (!_id) return null;
  const imagen = await coleccionImagenes().findOne({ anuncioId: _id });
  if (!imagen) return null;
  return { mime: imagen.mime, buffer: Buffer.from(imagen.datos.buffer) };
}

// ---------- Lectura de la imagen con IA ----------

function promptAnalisis() {
  return [
    'Eres el asistente de comunicaciones internas de North Services, empresa de servicios petroleros en Perú.',
    'Te paso la imagen de un anuncio interno (afiche, comunicado o flyer). Léela y devuelve SOLO un objeto JSON con estos campos:',
    '- "titulo": título corto y claro del anuncio, en español, máximo 100 caracteres. Usa el título de la imagen si lo tiene.',
    '- "resumen": 1 a 3 frases que expliquen qué se anuncia, a quién va dirigido y qué debe hacer el personal. Máximo 400 caracteres. No inventes datos que no estén en la imagen.',
    `- "categoria": una de ${CATEGORIAS.map((c) => `"${c}"`).join(', ')}. qhse = seguridad, salud, medio ambiente o calidad; rrhh = recursos humanos, beneficios, cumpleaños o personal; capacitacion = cursos o charlas; evento = celebraciones o reuniones; operaciones = trabajos de campo, equipos o procedimientos; general = cualquier otro.`,
    '- "prioridad": "importante" si es una alerta de seguridad, algo obligatorio o con fecha límite cercana; si no, "normal".',
    `- "fechaEvento": fecha del evento o fecha límite en formato YYYY-MM-DD, o null si no hay. Hoy es ${hoyLima()}: si la imagen no trae el año, usa el próximo que corresponda.`,
    '- "vigenteHasta": hasta qué día tiene sentido mostrar el anuncio (YYYY-MM-DD), normalmente el día del evento o la fecha límite; null si no se puede saber.',
    'Si la imagen no es un anuncio o no se puede leer, devuelve el JSON con "titulo" vacío.',
  ].join('\n');
}

function modelosAnalisis() {
  const propios = String(process.env.GEMINI_ANUNCIOS_MODELOS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return propios.length ? propios : MODELOS_POR_DEFECTO;
}

async function llamarGeminiImagen({ modelo, clave, mime, b64 }) {
  const control = new AbortController();
  const reloj = setTimeout(() => control.abort(), TIEMPO_LIMITE_MS);
  try {
    const respuesta = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${clave}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: control.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptAnalisis() }, { inline_data: { mime_type: mime, data: b64 } }] }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
    });
    const datos = await respuesta.json().catch(() => ({}));
    if (!respuesta.ok) throw new Error(`${modelo}: ${datos?.error?.message || `HTTP ${respuesta.status}`}`);
    const salida = (datos?.candidates?.[0]?.content?.parts || []).map((parte) => parte.text || '').join('').trim();
    if (!salida) throw new Error(`${modelo}: la API no devolvió texto`);
    // Algunos modelos envuelven el JSON en ```json ... ```.
    const json = salida.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    return JSON.parse(json);
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`${modelo}: tiempo de espera agotado`);
    throw error;
  } finally {
    clearTimeout(reloj);
  }
}

// Lee la imagen y propone los campos. No guarda nada.
async function analizarImagen(archivo) {
  const { mime, error } = validarImagen(archivo);
  if (error) return { ok: false, estado: 400, error };
  const claves = obtenerClavesGemini();
  if (!claves.length) return { ok: false, estado: 503, error: 'La lectura con IA no está configurada. Completa los campos a mano.' };

  const b64 = archivo.buffer.toString('base64');
  const errores = [];
  for (const modelo of modelosAnalisis()) {
    for (const clave of claves) {
      try {
        const propuesta = await llamarGeminiImagen({ modelo, clave, mime, b64 });
        const campos = limpiarCampos(propuesta || {});
        if (!campos.titulo) {
          return { ok: false, estado: 422, error: 'La IA no encontró un anuncio legible en la imagen. Completa los campos a mano.' };
        }
        return { ok: true, campos, modelo };
      } catch (errorModelo) {
        errores.push(errorModelo.message);
      }
    }
  }
  log.warn('[ANUNCIOS] No se pudo analizar la imagen:', errores.join(' | '));
  return { ok: false, estado: 502, error: 'La IA no pudo leer la imagen en este momento. Completa los campos a mano o inténtalo de nuevo.' };
}

module.exports = {
  CATEGORIAS,
  PRIORIDADES,
  MAX_BYTES_IMAGEN,
  listar,
  listarPendientes,
  listarDeAutor,
  obtener,
  crear,
  revisar,
  actualizar,
  eliminar,
  obtenerImagen,
  analizarImagen,
  limpiarCampos,
};
