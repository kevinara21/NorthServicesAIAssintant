/**
 * sugerencias.service.js
 *
 * Buzón ANÓNIMO de sugerencias de mejora. Cualquier usuario con sesión puede
 * enviar una sugerencia (categoría, título, descripción y hasta 3 imágenes);
 * el Administrador las revisa en Auditoría → Sugerencias.
 *
 * Privacidad: la sugerencia se guarda sin uid, correo, nombre ni rol. Para
 * frenar envíos masivos se cuenta en memoria cuántas envió cada usuario en
 * las últimas 24 horas, con una huella HMAC cuya clave se crea al iniciar el
 * servidor y nunca se guarda: no se puede volver al usuario ni se escribe en
 * la base de datos.
 */

const crypto = require('crypto');
const { ObjectId, Binary } = require('mongodb');
const log = require('../utils/logger');
const { getDB } = require('../db/mongodb');

const COLECCION = 'sugerencias';
const COLECCION_IMAGENES = 'sugerencias_imagenes';

const CATEGORIAS = ['asistente', 'documentos', 'recursos', 'starlink', 'interfaz', 'otro'];
const ESTADOS = ['nueva', 'en_revision', 'implementada', 'descartada'];
const TITULO = { min: 8, max: 120 };
const DESCRIPCION = { min: 30, max: 3000 };
const TEMA = { min: 3, max: 60 };
const MAX_IMAGENES = 3;
const MAX_BYTES_IMAGEN = 2 * 1024 * 1024;
const MAX_POR_DIA = 5;
const POR_PAGINA = 20;

// Se reconoce el formato por su contenido, no por lo que diga el navegador.
const FORMATOS = {
  'image/webp': (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
};

let preparado = null;

function coleccion() {
  return getDB().collection(COLECCION);
}

function coleccionImagenes() {
  return getDB().collection(COLECCION_IMAGENES);
}

function asegurarPreparado() {
  if (!preparado) {
    preparado = Promise.all([
      coleccion().createIndex({ fecha: -1 }),
      coleccion().createIndex({ estado: 1, fecha: -1 }),
      coleccionImagenes().createIndex({ sugerenciaId: 1 }),
    ]).catch((error) => {
      preparado = null;
      log.warn('[SUGERENCIAS] No se pudo preparar la colección:', error.message);
    });
  }
  return preparado;
}

// ---------- Límite de envíos sin guardar identidad ----------

const CLAVE_HUELLA = crypto.randomBytes(32);
const envios = new Map();
const DIA_MS = 24 * 60 * 60 * 1000;

function huella(uid) {
  return crypto.createHmac('sha256', CLAVE_HUELLA).update(String(uid)).digest('base64url');
}

function enviosRecientes(clave, ahora = Date.now()) {
  const lista = (envios.get(clave) || []).filter((fecha) => ahora - fecha < DIA_MS);
  if (lista.length) envios.set(clave, lista);
  else envios.delete(clave);
  return lista;
}

// ---------- Validación ----------

function limpiarTexto(valor, { multilinea = false } = {}) {
  let texto = String(valor ?? '').replace(/\r\n?/g, '\n');
  // Tabuladores y saltos (en el título) pasan a espacios; el resto de
  // caracteres de control se elimina.
  if (multilinea) texto = texto.replace(/\t/g, ' ');
  else texto = texto.replace(/\s+/g, ' ');
  texto = texto.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '');
  if (multilinea) texto = texto.replace(/[ ]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n');
  return texto.trim();
}

function validarImagen(archivo) {
  const tipo = Object.keys(FORMATOS).find((formato) => FORMATOS[formato](archivo.buffer));
  if (!tipo) return { error: 'Las imágenes deben ser JPG, PNG o WebP.' };
  if (archivo.buffer.length > MAX_BYTES_IMAGEN) return { error: 'Cada imagen debe pesar menos de 2 MB.' };
  return { tipo, datos: archivo.buffer };
}

/**
 * Crea una sugerencia. `uid` solo se usa para el límite diario en memoria.
 * Devuelve { ok, id } o { ok: false, estado, error }.
 */
async function crearSugerencia({ uid, categoria, tema, titulo, descripcion, archivos = [] }) {
  const clave = huella(uid);
  if (enviosRecientes(clave).length >= MAX_POR_DIA) {
    return { ok: false, estado: 429, error: `Puedes enviar hasta ${MAX_POR_DIA} sugerencias por día. Inténtalo mañana.` };
  }

  const categoriaLimpia = CATEGORIAS.includes(categoria) ? categoria : null;
  const tituloLimpio = limpiarTexto(titulo);
  const descripcionLimpia = limpiarTexto(descripcion, { multilinea: true });
  if (!categoriaLimpia) return { ok: false, estado: 400, error: 'Elige una categoría válida.' };
  // Con "Otro" el usuario escribe de qué parte del sistema se trata.
  const temaLimpio = categoriaLimpia === 'otro' ? limpiarTexto(tema) : '';
  if (categoriaLimpia === 'otro' && (temaLimpio.length < TEMA.min || temaLimpio.length > TEMA.max)) {
    return { ok: false, estado: 400, error: `Indica sobre qué parte es (entre ${TEMA.min} y ${TEMA.max} caracteres).` };
  }
  if (tituloLimpio.length < TITULO.min || tituloLimpio.length > TITULO.max) {
    return { ok: false, estado: 400, error: `El título debe tener entre ${TITULO.min} y ${TITULO.max} caracteres.` };
  }
  if (descripcionLimpia.length < DESCRIPCION.min || descripcionLimpia.length > DESCRIPCION.max) {
    return { ok: false, estado: 400, error: `La descripción debe tener entre ${DESCRIPCION.min} y ${DESCRIPCION.max} caracteres.` };
  }
  if (archivos.length > MAX_IMAGENES) return { ok: false, estado: 400, error: `Puedes adjuntar hasta ${MAX_IMAGENES} imágenes.` };

  const imagenes = [];
  for (const archivo of archivos) {
    const imagen = validarImagen(archivo);
    if (imagen.error) return { ok: false, estado: 400, error: imagen.error };
    imagenes.push(imagen);
  }

  await asegurarPreparado();
  const id = new ObjectId();
  const fecha = new Date();
  const documentosImagen = imagenes.map((imagen) => ({
    _id: new ObjectId(),
    sugerenciaId: id,
    tipo: imagen.tipo,
    tamano: imagen.datos.length,
    datos: new Binary(imagen.datos),
  }));

  // Primero las imágenes: si algo falla no queda una sugerencia que apunte a
  // imágenes que no existen.
  if (documentosImagen.length) await coleccionImagenes().insertMany(documentosImagen);
  try {
    await coleccion().insertOne({
      _id: id,
      fecha,
      categoria: categoriaLimpia,
      ...(temaLimpio ? { tema: temaLimpio } : {}),
      titulo: tituloLimpio,
      descripcion: descripcionLimpia,
      estado: 'nueva',
      imagenes: documentosImagen.map((imagen) => imagen._id),
      actualizada: fecha,
    });
  } catch (error) {
    if (documentosImagen.length) await coleccionImagenes().deleteMany({ sugerenciaId: id }).catch(() => {});
    throw error;
  }

  envios.set(clave, [...enviosRecientes(clave), Date.now()]);
  return { ok: true, id: id.toHexString() };
}

function idValido(texto) {
  return ObjectId.isValid(String(texto)) && String(new ObjectId(String(texto))) === String(texto);
}

async function listarSugerencias({ estado, categoria, pagina = 1 } = {}) {
  await asegurarPreparado();
  const filtro = {};
  if (ESTADOS.includes(estado)) filtro.estado = estado;
  if (CATEGORIAS.includes(categoria)) filtro.categoria = categoria;
  const paginaActual = Math.max(1, Number.parseInt(pagina, 10) || 1);

  const filtroConteo = CATEGORIAS.includes(categoria) ? { categoria } : {};
  const [items, total, porEstado] = await Promise.all([
    coleccion().find(filtro).sort({ fecha: -1 }).skip((paginaActual - 1) * POR_PAGINA).limit(POR_PAGINA).toArray(),
    coleccion().countDocuments(filtro),
    coleccion().aggregate([{ $match: filtroConteo }, { $group: { _id: '$estado', total: { $sum: 1 } } }]).toArray(),
  ]);

  return {
    items: items.map((item) => ({
      id: item._id.toHexString(),
      fecha: item.fecha,
      categoria: item.categoria,
      tema: item.tema || '',
      titulo: item.titulo,
      descripcion: item.descripcion,
      estado: item.estado,
      imagenes: (item.imagenes || []).map((imagen) => imagen.toHexString()),
    })),
    total,
    pagina: paginaActual,
    paginas: Math.max(1, Math.ceil(total / POR_PAGINA)),
    porEstado: Object.fromEntries(ESTADOS.map((nombre) => [nombre, porEstado.find((fila) => fila._id === nombre)?.total || 0])),
  };
}

async function cambiarEstado(id, estado) {
  if (!idValido(id)) return { ok: false, estado: 400, error: 'Sugerencia no válida.' };
  if (!ESTADOS.includes(estado)) return { ok: false, estado: 400, error: 'Estado no válido.' };
  const { matchedCount } = await coleccion().updateOne(
    { _id: new ObjectId(id) },
    { $set: { estado, actualizada: new Date() } },
  );
  return matchedCount ? { ok: true } : { ok: false, estado: 404, error: 'La sugerencia ya no existe.' };
}

async function eliminarSugerencia(id) {
  if (!idValido(id)) return { ok: false, estado: 400, error: 'Sugerencia no válida.' };
  const objetoId = new ObjectId(id);
  const { deletedCount } = await coleccion().deleteOne({ _id: objetoId });
  await coleccionImagenes().deleteMany({ sugerenciaId: objetoId });
  return deletedCount ? { ok: true } : { ok: false, estado: 404, error: 'La sugerencia ya no existe.' };
}

async function obtenerImagen(id) {
  if (!idValido(id)) return null;
  const imagen = await coleccionImagenes().findOne({ _id: new ObjectId(id) });
  if (!imagen) return null;
  return { tipo: imagen.tipo, datos: Buffer.from(imagen.datos.buffer) };
}

module.exports = {
  crearSugerencia,
  listarSugerencias,
  cambiarEstado,
  eliminarSugerencia,
  obtenerImagen,
  CATEGORIAS,
  ESTADOS,
  MAX_IMAGENES,
  MAX_BYTES_IMAGEN,
};
