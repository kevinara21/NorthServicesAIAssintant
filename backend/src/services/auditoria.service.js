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

const { ObjectId } = require('mongodb');
const log = require('../utils/logger');
const { escaparRegex } = require('../utils/texto');
const { getDB } = require('../db/mongodb');

const COLECCION = 'auditoria_eventos';
const MAX_FUENTES = 15;
const LIMITE_EXPORTACION = 20000;
// Fuentes y descargas del panel de Auditoría: el panel se desplaza por
// dentro, así que se mandan más que el top 10 de los reportes.
const LIMITE_RANKING = 50;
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
// VALORACIÓN DE LAS RESPUESTAS (útil / no útil desde el chat)
// ============================================================

// La valoración también es anónima: solo se guarda si la respuesta fue útil
// y, si no lo fue, uno de estos motivos fijos (nunca texto libre).
const MOTIVOS_DISLIKE = ['incorrecta', 'incompleta', 'fuente_equivocada', 'no_entendio'];
const VIGENCIA_VALORACION_MS = 7 * 24 * 60 * 60 * 1000;

// Consultas cuyo evento todavía no se ha escrito en la base (la respuesta
// sigue en curso o se está guardando). Si el usuario vota antes, el voto se
// guarda aquí y se aplica al escribir el evento.
const pendientes = new Map();
const VIGENCIA_PENDIENTE_MS = 10 * 60 * 1000;

function limpiarPendientes() {
  const limite = Date.now() - VIGENCIA_PENDIENTE_MS;
  for (const [id, pendiente] of pendientes) {
    if (pendiente.creado < limite) pendientes.delete(id);
  }
}

function normalizarValoracion(valor, motivo) {
  if (valor === null || valor === '' || valor === undefined) return { valoracion: null };
  if (valor !== 'like' && valor !== 'dislike') return null;
  if (valor === 'like') return { valoracion: { valor, motivo: null } };
  const motivoValido = MOTIVOS_DISLIKE.includes(motivo) ? motivo : null;
  return { valoracion: { valor, motivo: motivoValido } };
}

async function aplicarValoracion(id, valoracion) {
  const cambio = valoracion
    ? { $set: { valoracion: { ...valoracion, fecha: new Date() } } }
    : { $unset: { valoracion: '' } };
  const { matchedCount } = await coleccion().updateOne({ _id: id, tipo: 'consulta' }, cambio);
  return matchedCount > 0;
}

/**
 * Guarda (o quita, con valor null) la valoración de una respuesta del
 * asistente. Devuelve false si la consulta no existe o ya es muy antigua.
 */
async function valorarConsulta(idTexto, valor, motivo) {
  if (!ObjectId.isValid(idTexto) || String(idTexto).length !== 24) return { ok: false, motivo: 'id' };
  const normalizada = normalizarValoracion(valor, motivo);
  if (!normalizada) return { ok: false, motivo: 'valor' };

  const id = new ObjectId(String(idTexto));
  if (Date.now() - id.getTimestamp().getTime() > VIGENCIA_VALORACION_MS) return { ok: false, motivo: 'antigua' };

  await asegurarPreparado();
  if (await aplicarValoracion(id, normalizada.valoracion)) return { ok: true };

  // El evento aún no está en la base: se recuerda el voto y se reintenta por
  // si se escribió entre tanto.
  const pendiente = pendientes.get(String(id));
  if (!pendiente) return { ok: false, motivo: 'no_existe' };
  pendiente.valoracion = normalizada.valoracion;
  pendiente.tieneVoto = true;
  if (await aplicarValoracion(id, normalizada.valoracion)) pendientes.delete(String(id));
  return { ok: true };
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

  // Identificador anónimo de la consulta: el chat lo recibe en la cabecera
  // X-Consulta-Id y lo usa para enviar el útil / no útil de esa respuesta.
  const id = new ObjectId();
  limpiarPendientes();
  pendientes.set(String(id), { creado: Date.now(), tieneVoto: false, valoracion: null });
  if (!res.headersSent) res.setHeader('X-Consulta-Id', String(id));

  res.write = (chunk, ...resto) => {
    try {
      leerEventosSse(estado, chunk);
    } catch {
      // La auditoría nunca debe interrumpir la respuesta.
    }
    return escribirOriginal(chunk, ...resto);
  };

  res.once('close', async () => {
    await guardar({
      _id: id,
      tipo: 'consulta',
      resultado: resultadoConsulta(estado, res),
      fuentes: [...estado.fuentes],
      duracionMs: Date.now() - inicio,
    });
    // Voto que llegó antes de escribir el evento.
    const pendiente = pendientes.get(String(id));
    pendientes.delete(String(id));
    if (pendiente?.tieneVoto) {
      aplicarValoracion(id, pendiente.valoracion).catch((error) => {
        log.warn('[AUDITORIA] No se pudo aplicar la valoración pendiente:', error.message);
      });
    }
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

// `desde` y `hasta` llegan como YYYY-MM-DD; `hasta` incluye todo ese día.
function construirFiltro({ tipo, desde, hasta, q, valoracion } = {}) {
  const filtro = {};
  if (tipo === 'consulta' || tipo === 'descarga') filtro.tipo = tipo;

  // La valoración solo existe en las consultas.
  if (valoracion === 'like' || valoracion === 'dislike') {
    filtro.tipo = 'consulta';
    filtro['valoracion.valor'] = valoracion;
  } else if (valoracion === 'sin_valorar') {
    filtro.tipo = 'consulta';
    filtro.valoracion = { $exists: false };
  }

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
const PROYECCION = {
  tipo: 1, fecha: 1, resultado: 1, fuentes: 1, recurso: 1, archivo: 1, duracionMs: 1,
  'valoracion.valor': 1, 'valoracion.motivo': 1,
};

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
          { $limit: LIMITE_RANKING },
        ],
        descargas: [
          { $match: { tipo: 'descarga' } },
          { $group: { _id: { $ifNull: ['$archivo', '$recursoId'] }, recurso: { $last: '$recurso' }, total: { $sum: 1 } } },
          { $sort: { total: -1 } },
          { $limit: LIMITE_RANKING },
        ],
        // Duraciones de las consultas respondidas (con o sin fuentes): se
        // calculan promedio, mediana, mínimo y máximo. Los saludos, fuera de
        // alcance y errores no cuentan porque no generan una respuesta real.
        tiempo: [
          { $match: { tipo: 'consulta', resultado: { $in: ['con_fuentes', 'sin_fuentes'] }, duracionMs: { $type: 'number' } } },
          { $group: { _id: null, duraciones: { $push: '$duracionMs' } } },
        ],
        valoraciones: [
          { $match: { tipo: 'consulta', 'valoracion.valor': { $in: ['like', 'dislike'] } } },
          { $group: { _id: '$valoracion.valor', total: { $sum: 1 } } },
        ],
        motivos: [
          { $match: { tipo: 'consulta', 'valoracion.valor': 'dislike' } },
          { $group: { _id: { $ifNull: ['$valoracion.motivo', 'sin_motivo'] }, total: { $sum: 1 } } },
          { $sort: { total: -1 } },
        ],
        fuentesDislike: [
          { $match: { tipo: 'consulta', 'valoracion.valor': 'dislike' } },
          { $unwind: '$fuentes' },
          { $group: { _id: '$fuentes', total: { $sum: 1 } } },
          { $sort: { total: -1 } },
          { $limit: 5 },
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

  const duraciones = [...(resultado.tiempo[0]?.duraciones || [])].sort((a, b) => a - b);
  const mitad = Math.floor(duraciones.length / 2);
  const tiempo = duraciones.length
    ? {
      consultas: duraciones.length,
      sumaMs: Math.round(duraciones.reduce((suma, valor) => suma + valor, 0)),
      promedioMs: Math.round(duraciones.reduce((suma, valor) => suma + valor, 0) / duraciones.length),
      medianaMs: Math.round(duraciones.length % 2 ? duraciones[mitad] : (duraciones[mitad - 1] + duraciones[mitad]) / 2),
      minimoMs: Math.round(duraciones[0]),
      maximoMs: Math.round(duraciones[duraciones.length - 1]),
    }
    : { consultas: 0, sumaMs: 0, promedioMs: 0, medianaMs: 0, minimoMs: 0, maximoMs: 0 };

  const votos = { like: 0, dislike: 0 };
  for (const fila of resultado.valoraciones) votos[fila._id] = fila.total;

  return {
    valoraciones: {
      likes: votos.like,
      dislikes: votos.dislike,
      motivos: resultado.motivos.map((fila) => ({ motivo: fila._id, total: fila.total })),
      fuentesDislike: resultado.fuentesDislike.map((fila) => ({ fuente: fila._id, total: fila.total })),
    },
    agrupar,
    serie: completarSerie(puntos, agrupar, soloFecha(parametros.desde), soloFecha(parametros.hasta)),
    totalConsultas: totales.consulta,
    totalDescargas: totales.descarga,
    tiempoPromedioMs: tiempo.promedioMs,
    tiempo,
    porMes: [...meses.values()],
    porResultado: resultado.porResultado.map((fila) => ({ resultado: fila._id, total: fila.total })),
    fuentes: resultado.fuentes.map((fila) => ({ fuente: fila._id, total: fila.total })),
    descargas: resultado.descargas.map((fila) => ({ archivo: fila._id || '(sin nombre)', recurso: fila.recurso, total: fila.total })),
  };
}

/**
 * Calidad de las respuestas para el dashboard: % de respuestas útiles en los
 * últimos `dias` y en el periodo anterior del mismo largo (para la tendencia).
 * Solo devuelve totales, nunca eventos.
 */
async function calidadReciente(dias = 30) {
  await asegurarPreparado();
  const ahora = Date.now();
  const largo = dias * 24 * 60 * 60 * 1000;
  const inicioActual = new Date(ahora - largo);
  const inicioAnterior = new Date(ahora - 2 * largo);

  const filas = await coleccion().aggregate([
    { $match: { tipo: 'consulta', 'valoracion.valor': { $in: ['like', 'dislike'] }, fecha: { $gte: inicioAnterior } } },
    {
      $group: {
        _id: { actual: { $gte: ['$fecha', inicioActual] }, valor: '$valoracion.valor' },
        total: { $sum: 1 },
      },
    },
  ]).toArray();

  const periodo = (actual) => {
    const likes = filas.find((f) => f._id.actual === actual && f._id.valor === 'like')?.total || 0;
    const dislikes = filas.find((f) => f._id.actual === actual && f._id.valor === 'dislike')?.total || 0;
    const total = likes + dislikes;
    return { likes, dislikes, total, porcentaje: total ? Math.round((likes / total) * 100) : null };
  };

  return { dias, actual: periodo(true), anterior: periodo(false) };
}

/**
 * Eventos (más recientes primero) para los reportes Excel y PDF, con los
 * mismos filtros que la tabla de Auditoría.
 */
async function eventosParaReporte(parametros = {}) {
  await asegurarPreparado();
  return coleccion()
    .find(construirFiltro(parametros), { projection: PROYECCION })
    .sort({ fecha: -1 })
    .limit(LIMITE_EXPORTACION)
    .toArray();
}

module.exports = {
  observarConsulta,
  valorarConsulta,
  auditarDescarga,
  listarEventos,
  resumen,
  eventosParaReporte,
  calidadReciente,
  LIMITE_EXPORTACION,
};
