/**
 * auditoria.service.js
 *
 * Registro ANÓNIMO de uso de la plataforma: guarda en MongoDB cada consulta
 * al asistente y cada descarga de software, manuales o archivos, para medir
 * el uso real (consultas por mes, descargas por archivo). El Administrador lo
 * consulta desde Administración → Auditoría.
 *
 * Privacidad: no se guarda el texto de las preguntas ni quién consultó o
 * descargó. Cada evento solo tiene la fecha, el resultado, las fuentes que
 * citó el asistente (nombres de manuales) o el archivo descargado.
 *
 * El registro nunca debe frenar ni romper la respuesta al usuario: se escribe
 * cuando la respuesta ya terminó y cualquier error solo queda en el log.
 */

const log = require('../utils/logger');
const { getDB } = require('../db/mongodb');

const COLECCION = 'auditoria_eventos';
const MAX_FUENTES = 15;
const LIMITE_EXPORTACION = 20000;
const ZONA_HORARIA = 'America/Lima';

// Campos personales que guardaba la primera versión del registro. Se borran
// de los eventos antiguos la primera vez que se usa el registro.
const CAMPOS_PERSONALES = ['uid', 'email', 'nombre', 'rol', 'area', 'pregunta'];

let preparado = null;

function coleccion() {
  return getDB().collection(COLECCION);
}

async function preparar() {
  await Promise.all([
    coleccion().createIndex({ fecha: -1 }),
    coleccion().createIndex({ tipo: 1, fecha: -1 }),
  ]);
  await coleccion().dropIndex('uid_1_fecha_-1').catch(() => {});

  const filtroPersonal = { $or: CAMPOS_PERSONALES.map((campo) => ({ [campo]: { $exists: true } })) };
  const quitar = Object.fromEntries(CAMPOS_PERSONALES.map((campo) => [campo, '']));
  const { modifiedCount } = await coleccion().updateMany(filtroPersonal, { $unset: quitar });
  if (modifiedCount) log.info(`[AUDITORIA] Datos personales eliminados de ${modifiedCount} eventos antiguos.`);
}

function asegurarPreparado() {
  if (!preparado) {
    preparado = preparar().catch((error) => {
      preparado = null;
      log.warn('[AUDITORIA] No se pudo preparar la colección:', error.message);
    });
  }
  return preparado;
}

async function guardar(evento) {
  try {
    await asegurarPreparado();
    await coleccion().insertOne({ ...evento, fecha: new Date() });
  } catch (error) {
    log.warn('[AUDITORIA] No se pudo registrar el evento:', error.message);
  }
}

// ============================================================
// CONSULTAS AL ASISTENTE
// ============================================================

// Lee los eventos SSE que el chat envía al navegador ("data: {...}\n\n")
// para saber qué fuentes citó y si terminó con error, sin tocar cada una
// de las salidas del endpoint.
function leerEventosSse(estado, chunk) {
  const texto = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
  if (!texto.includes('data:')) return;

  for (const bloque of texto.split('\n\n')) {
    const linea = bloque.trim();
    if (!linea.startsWith('data:')) continue;
    let datos;
    try {
      datos = JSON.parse(linea.slice(5).trim());
    } catch {
      continue;
    }
    if (datos.tipo === 'fuentes' && Array.isArray(datos.fuentes)) {
      for (const fuente of datos.fuentes) {
        const nombre = String(fuente?.documento || fuente?.nombre || '').trim();
        if (nombre && estado.fuentes.size < MAX_FUENTES) estado.fuentes.add(nombre);
      }
    } else if (datos.tipo === 'error') {
      estado.error = true;
    }
  }
}

function resultadoConsulta(estado, res) {
  if (res.statusCode >= 500 || estado.error) return 'error';
  if (res.statusCode >= 400) return 'rechazada';
  if (!res.writableFinished) return 'cancelada';
  if (res.locals?.auditoriaResultado) return res.locals.auditoriaResultado;
  return estado.fuentes.size > 0 ? 'con_fuentes' : 'sin_fuentes';
}

/**
 * Empieza a observar una consulta al chat. Se llama una vez, cuando la
 * pregunta ya fue validada; el evento se guarda al cerrarse la respuesta.
 */
function observarConsulta(res, inicio = Date.now()) {
  const estado = { fuentes: new Set(), error: false };
  const escribirOriginal = res.write.bind(res);

  res.write = (chunk, ...resto) => {
    try {
      leerEventosSse(estado, chunk);
    } catch {
      // La auditoría nunca debe interrumpir la respuesta.
    }
    return escribirOriginal(chunk, ...resto);
  };

  res.once('close', () => {
    guardar({
      tipo: 'consulta',
      resultado: resultadoConsulta(estado, res),
      fuentes: [...estado.fuentes],
      duracionMs: Date.now() - inicio,
    });
  });
}

// ============================================================
// DESCARGAS
// ============================================================

function nombreDesdeContentDisposition(valor) {
  const texto = String(valor || '');
  const utf8 = texto.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const simple = texto.match(/filename="?([^";]+)"?/i);
  return simple ? simple[1] : '';
}

/**
 * Middleware para las rutas de descarga. Registra la descarga solo si el
 * archivo se envió completo (HTTP 200), sin datos de quién la hizo.
 */
function auditarDescarga(recurso) {
  return (req, res, next) => {
    const inicio = Date.now();
    res.once('finish', () => {
      if (res.statusCode !== 200) return;
      guardar({
        tipo: 'descarga',
        recurso,
        recursoId: req.params?.id || null,
        archivo: nombreDesdeContentDisposition(res.getHeader('Content-Disposition')),
        duracionMs: Date.now() - inicio,
      });
    });
    next();
  };
}

// ============================================================
// CONSULTA DEL REGISTRO (Administración → Auditoría)
// ============================================================

// Lima no tiene horario de verano: siempre UTC-5.
const DESFASE_LIMA = '-05:00';

// Una fecha YYYY-MM-DD se interpreta como la medianoche de ese día en Lima.
function fechaValida(valor) {
  if (!valor) return null;
  const texto = String(valor);
  const fecha = new Date(/^\d{4}-\d{2}-\d{2}$/.test(texto) ? `${texto}T00:00:00${DESFASE_LIMA}` : texto);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

// ------------------------------------------------------------
// Serie temporal por hora, día, semana (lunes a domingo) o mes
// ------------------------------------------------------------

const UNIDADES = { hora: 'hour', dia: 'day', semana: 'week', mes: 'month' };
const FORMATOS = { hora: '%Y-%m-%dT%H', dia: '%Y-%m-%d', semana: '%Y-%m-%d', mes: '%Y-%m-%d' };
const MAX_PUNTOS = 400;

function ahoraEnLima() {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return { dia: `${partes.year}-${partes.month}-${partes.day}`, hora: partes.hour };
}

// Las claves de periodo son el inicio de la hora (YYYY-MM-DDTHH), del día,
// de la semana (lunes) o del mes (YYYY-MM-DD) en hora de Lima. Se recorren
// como fechas UTC para no depender de la zona horaria del servidor.
function inicioPeriodo(clave, agrupar) {
  if (agrupar === 'hora') return new Date(`${clave.length === 10 ? `${clave}T00` : clave}:00:00Z`);
  const fecha = new Date(`${clave.slice(0, 10)}T00:00:00Z`);
  if (agrupar === 'semana') fecha.setUTCDate(fecha.getUTCDate() - ((fecha.getUTCDay() + 6) % 7));
  if (agrupar === 'mes') fecha.setUTCDate(1);
  return fecha;
}

function siguientePeriodo(fecha, agrupar) {
  const siguiente = new Date(fecha);
  if (agrupar === 'hora') siguiente.setUTCHours(siguiente.getUTCHours() + 1);
  if (agrupar === 'dia') siguiente.setUTCDate(siguiente.getUTCDate() + 1);
  if (agrupar === 'semana') siguiente.setUTCDate(siguiente.getUTCDate() + 7);
  if (agrupar === 'mes') siguiente.setUTCMonth(siguiente.getUTCMonth() + 1);
  return siguiente;
}

function claveDe(fecha, agrupar) {
  return fecha.toISOString().slice(0, agrupar === 'hora' ? 13 : 10);
}

// Completa con ceros los periodos sin actividad, para que la gráfica muestre
// los huecos en lugar de juntar barras de fechas separadas. No pasa de la
// hora o el día actual.
function completarSerie(puntos, agrupar, desde, hasta) {
  const ahora = ahoraEnLima();
  const claves = [...puntos.keys()].sort();
  let primera = desde || claves[0];
  let ultima;
  if (hasta && hasta < ahora.dia) ultima = agrupar === 'hora' ? `${hasta}T23` : hasta;
  else if (desde || hasta) ultima = agrupar === 'hora' ? `${ahora.dia}T${ahora.hora}` : ahora.dia;
  else ultima = claves[claves.length - 1];
  if (!primera || !ultima) return [];
  if (agrupar === 'hora' && primera.length === 10) primera = `${primera}T00`;

  const serie = [];
  const fin = inicioPeriodo(ultima, agrupar);
  for (let actual = inicioPeriodo(primera, agrupar); actual <= fin; actual = siguientePeriodo(actual, agrupar)) {
    if (serie.length >= MAX_PUNTOS) break;
    const clave = claveDe(actual, agrupar);
    serie.push(puntos.get(clave) || { periodo: clave, consultas: 0, descargas: 0 });
  }
  return serie;
}

function soloFecha(valor) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(valor || '')) ? String(valor) : null;
}

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// `desde` y `hasta` llegan como YYYY-MM-DD; `hasta` incluye todo ese día.
function construirFiltro({ tipo, desde, hasta, q } = {}) {
  const filtro = {};
  if (tipo === 'consulta' || tipo === 'descarga') filtro.tipo = tipo;

  const inicio = fechaValida(desde);
  const finBase = fechaValida(hasta);
  if (inicio || finBase) {
    filtro.fecha = {};
    if (inicio) filtro.fecha.$gte = inicio;
    if (finBase) filtro.fecha.$lt = new Date(finBase.getTime() + 24 * 60 * 60 * 1000);
  }

  const busqueda = String(q || '').trim().slice(0, 100);
  if (busqueda) {
    const regex = new RegExp(escaparRegex(busqueda), 'i');
    filtro.$or = [{ archivo: regex }, { fuentes: regex }];
  }
  return filtro;
}

// Solo los campos anónimos, por si quedara algún evento antiguo sin limpiar.
const PROYECCION = { tipo: 1, fecha: 1, resultado: 1, fuentes: 1, recurso: 1, archivo: 1, duracionMs: 1 };

async function listarEventos(parametros = {}) {
  await asegurarPreparado();
  const limite = Math.min(Math.max(Number(parametros.limite) || 50, 1), 200);
  const pagina = Math.max(Number(parametros.pagina) || 1, 1);
  const filtro = construirFiltro(parametros);

  const [eventos, total] = await Promise.all([
    coleccion()
      .find(filtro, { projection: PROYECCION })
      .sort({ fecha: -1 })
      .skip((pagina - 1) * limite)
      .limit(limite)
      .toArray(),
    coleccion().countDocuments(filtro),
  ]);

  return {
    eventos: eventos.map(({ _id, ...resto }) => ({ id: String(_id), ...resto })),
    total,
    pagina,
    paginas: Math.max(Math.ceil(total / limite), 1),
  };
}

async function resumen(parametros = {}) {
  await asegurarPreparado();
  // El resumen usa el rango de fechas, pero no el tipo ni la búsqueda: siempre
  // muestra consultas y descargas juntas.
  const filtro = construirFiltro({ desde: parametros.desde, hasta: parametros.hasta });
  const agrupar = UNIDADES[parametros.agrupar] ? parametros.agrupar : 'mes';

  const [resultado] = await coleccion().aggregate([
    { $match: filtro },
    {
      $facet: {
        porTipo: [{ $group: { _id: '$tipo', total: { $sum: 1 } } }],
        serie: [
          {
            $group: {
              _id: {
                periodo: {
                  $dateToString: {
                    format: FORMATOS[agrupar],
                    timezone: ZONA_HORARIA,
                    date: { $dateTrunc: { date: '$fecha', unit: UNIDADES[agrupar], timezone: ZONA_HORARIA, startOfWeek: 'monday' } },
                  },
                },
                tipo: '$tipo',
              },
              total: { $sum: 1 },
            },
          },
        ],
        porMes: [
          {
            $group: {
              _id: {
                mes: { $dateToString: { format: '%Y-%m', date: '$fecha', timezone: ZONA_HORARIA } },
                tipo: '$tipo',
              },
              total: { $sum: 1 },
            },
          },
          { $sort: { '_id.mes': 1 } },
        ],
        porResultado: [
          { $match: { tipo: 'consulta' } },
          { $group: { _id: '$resultado', total: { $sum: 1 } } },
          { $sort: { total: -1 } },
        ],
        fuentes: [
          { $match: { tipo: 'consulta' } },
          { $unwind: '$fuentes' },
          { $group: { _id: '$fuentes', total: { $sum: 1 } } },
          { $sort: { total: -1 } },
          { $limit: 10 },
        ],
        descargas: [
          { $match: { tipo: 'descarga' } },
          { $group: { _id: { $ifNull: ['$archivo', '$recursoId'] }, recurso: { $last: '$recurso' }, total: { $sum: 1 } } },
          { $sort: { total: -1 } },
          { $limit: 10 },
        ],
        tiempo: [
          { $match: { tipo: 'consulta', resultado: { $in: ['con_fuentes', 'sin_fuentes'] } } },
          { $group: { _id: null, promedioMs: { $avg: '$duracionMs' } } },
        ],
      },
    },
  ]).toArray();

  const totales = { consulta: 0, descarga: 0 };
  for (const fila of resultado.porTipo) totales[fila._id] = fila.total;

  const meses = new Map();
  for (const fila of resultado.porMes) {
    const actual = meses.get(fila._id.mes) || { mes: fila._id.mes, consultas: 0, descargas: 0 };
    if (fila._id.tipo === 'consulta') actual.consultas = fila.total;
    if (fila._id.tipo === 'descarga') actual.descargas = fila.total;
    meses.set(fila._id.mes, actual);
  }

  const puntos = new Map();
  for (const fila of resultado.serie) {
    const actual = puntos.get(fila._id.periodo) || { periodo: fila._id.periodo, consultas: 0, descargas: 0 };
    if (fila._id.tipo === 'consulta') actual.consultas = fila.total;
    if (fila._id.tipo === 'descarga') actual.descargas = fila.total;
    puntos.set(fila._id.periodo, actual);
  }

  return {
    agrupar,
    serie: completarSerie(puntos, agrupar, soloFecha(parametros.desde), soloFecha(parametros.hasta)),
    totalConsultas: totales.consulta,
    totalDescargas: totales.descarga,
    tiempoPromedioMs: Math.round(resultado.tiempo[0]?.promedioMs || 0),
    porMes: [...meses.values()],
    porResultado: resultado.porResultado.map((fila) => ({ resultado: fila._id, total: fila.total })),
    fuentes: resultado.fuentes.map((fila) => ({ fuente: fila._id, total: fila.total })),
    descargas: resultado.descargas.map((fila) => ({ archivo: fila._id || '(sin nombre)', recurso: fila.recurso, total: fila.total })),
  };
}

function celdaCsv(valor) {
  const texto = Array.isArray(valor) ? valor.join(' | ') : String(valor ?? '');
  // Evita que Excel interprete una celda como fórmula.
  const seguro = /^[=+\-@]/.test(texto) ? `'${texto}` : texto;
  return `"${seguro.replace(/"/g, '""')}"`;
}

async function exportarCsv(parametros = {}) {
  await asegurarPreparado();
  const eventos = await coleccion()
    .find(construirFiltro(parametros), { projection: PROYECCION })
    .sort({ fecha: -1 })
    .limit(LIMITE_EXPORTACION)
    .toArray();

  const columnas = ['Fecha (Lima)', 'Tipo', 'Resultado / Recurso', 'Fuentes citadas / Archivo', 'Duración (ms)'];
  const formatoFecha = new Intl.DateTimeFormat('es-PE', {
    timeZone: ZONA_HORARIA,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const filas = eventos.map((evento) => [
    formatoFecha.format(evento.fecha),
    evento.tipo,
    evento.tipo === 'consulta' ? evento.resultado : evento.recurso,
    evento.tipo === 'consulta' ? evento.fuentes || [] : evento.archivo,
    evento.duracionMs,
  ].map(celdaCsv).join(','));

  // BOM para que Excel abra las tildes correctamente.
  return `﻿${columnas.map(celdaCsv).join(',')}\n${filas.join('\n')}\n`;
}

module.exports = {
  observarConsulta,
  auditarDescarga,
  listarEventos,
  resumen,
  exportarCsv,
};
