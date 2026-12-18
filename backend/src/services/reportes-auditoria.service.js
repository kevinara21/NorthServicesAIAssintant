/**
 * reportes-auditoria.service.js
 *
 * Reportes descargables de Administración → Auditoría:
 *   - Excel (.xlsx) con resumen, uso en el tiempo y detalle de actividad.
 *   - PDF con indicadores, gráficos y el detalle más reciente.
 *
 * Ambos usan los mismos filtros que la pantalla y siguen siendo anónimos:
 * no contienen preguntas ni datos de quién consultó o descargó.
 */

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const SVGtoPDF = require('svg-to-pdfkit');
const auditoria = require('./auditoria.service');

const LOGO_SVG = fs.readFileSync(path.join(__dirname, '../assets/logo-north-services.svg'), 'utf8');
const LOGO_PNG = path.join(__dirname, '../assets/logo-north-services.png');
const LOGO_PROPORCION = 1280 / 421;

const EMPRESA = 'North Services & Rental Tools S.R.L.';
const PLATAFORMA = 'North Services AI Assistant';
const ZONA_HORARIA = 'America/Lima';
const DESFASE_LIMA_MS = 5 * 60 * 60 * 1000;

const COLORES = {
  marca: '#DD2226',
  texto: '#1F2937',
  suave: '#6B7280',
  tenue: '#9CA3AF',
  linea: '#E5E7EB',
  fondo: '#F7F7F8',
  consultas: '#DD2226',
  descargas: '#2563EB',
  util: '#15803D',
  noUtil: '#B91C1C',
};

const RESULTADOS = {
  con_fuentes: 'Respondida con fuentes',
  sin_fuentes: 'Sin fuentes',
  fuera_de_alcance: 'Fuera de alcance',
  saludo: 'Saludo',
  error: 'Error',
  cancelada: 'Cancelada',
  rechazada: 'Rechazada',
};

const MOTIVOS = {
  incorrecta: 'Incorrecta',
  incompleta: 'Incompleta',
  fuente_equivocada: 'Fuente equivocada',
  no_entendio: 'No entendió la pregunta',
  sin_motivo: 'Sin motivo indicado',
};

const RECURSOS = { software: 'Software', manual: 'Manual', archivo: 'Archivo' };
const TIPOS = { consulta: 'Consulta', descarga: 'Descarga' };
const VALORACIONES = { like: 'Útil', dislike: 'No útil', sin_valorar: 'Sin valorar' };
const AGRUPACIONES = { hora: 'Por hora', dia: 'Por día', semana: 'Por semana', mes: 'Por mes' };
// Periodos rápidos de la pantalla (botones Hora / Día / Semana / Mes / Todo).
const PERIODOS = {
  hoy: 'Hoy',
  '7dias': 'Últimos 7 días',
  '30dias': 'Últimos 30 días',
  '12meses': 'Últimos 12 meses',
  todo: 'Todo el historial',
};
const UNIDADES = {
  hora: ['hora', 'horas'], dia: ['día', 'días'], semana: ['semana', 'semanas'], mes: ['mes', 'meses'],
};

// ============================================================
// DATOS COMUNES
// ============================================================

const formatoFechaTabla = new Intl.DateTimeFormat('es-PE', {
  timeZone: ZONA_HORARIA, day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

const formatoFechaHora = new Intl.DateTimeFormat('es-PE', {
  timeZone: ZONA_HORARIA, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function fechaCorta(iso) {
  const [anio, mes, dia] = String(iso).slice(0, 10).split('-');
  return `${dia}/${mes}/${anio}`;
}

function descripcionPeriodo({ desde, hasta, periodo }, agrupar) {
  const nombre = PERIODOS[periodo];
  const porUnidad = AGRUPACIONES[agrupar] ? ` · ${AGRUPACIONES[agrupar].toLowerCase()}` : '';
  if (nombre && periodo !== 'todo') {
    const rango = desde === hasta ? fechaCorta(desde) : `del ${fechaCorta(desde)} al ${fechaCorta(hasta)}`;
    return `${nombre} (${rango})${porUnidad}`;
  }
  if (!desde && !hasta) return `Todo el historial registrado${porUnidad}`;
  if (desde && hasta) return `Del ${fechaCorta(desde)} al ${fechaCorta(hasta)}${porUnidad}`;
  if (desde) return `Desde el ${fechaCorta(desde)}`;
  if (hasta) return `Hasta el ${fechaCorta(hasta)}`;
  return 'Todo el historial registrado';
}

function descripcionFiltros({ tipo, valoracion, q }) {
  const partes = [];
  if (TIPOS[tipo]) partes.push(`Tipo: ${TIPOS[tipo]}s`);
  if (VALORACIONES[valoracion]) partes.push(`Valoración: ${VALORACIONES[valoracion]}`);
  if (q && String(q).trim()) partes.push(`Búsqueda: "${String(q).trim().slice(0, 60)}"`);
  return partes.join(' · ');
}

// Misma regla que la pantalla cuando el usuario no elige la agrupación.
function agrupacionAutomatica({ desde, hasta }) {
  if (!desde) return 'mes';
  const fin = hasta || new Date().toLocaleDateString('en-CA', { timeZone: ZONA_HORARIA });
  const dias = Math.round((Date.parse(`${fin}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86400000) + 1;
  if (dias <= 2) return 'hora';
  if (dias <= 31) return 'dia';
  if (dias <= 190) return 'semana';
  return 'mes';
}

function etiquetaPeriodo(clave, agrupar) {
  if (agrupar === 'hora') return `${fechaCorta(clave)} ${clave.slice(11, 13)}:00`;
  if (agrupar === 'mes') {
    const fecha = new Date(`${clave.slice(0, 7)}-01T12:00:00Z`);
    const texto = fecha.toLocaleDateString('es-PE', { month: 'short', year: 'numeric', timeZone: 'UTC' }).replace('.', '');
    return texto.charAt(0).toUpperCase() + texto.slice(1);
  }
  if (agrupar === 'semana') return `Sem. ${fechaCorta(clave).slice(0, 5)}`;
  return fechaCorta(clave).slice(0, 5);
}

function valoracionTexto(evento) {
  return VALORACIONES[evento.valoracion?.valor] || '';
}

async function reunirDatos(parametros = {}) {
  const agrupar = AGRUPACIONES[parametros.agrupar] ? parametros.agrupar : agrupacionAutomatica(parametros);
  const [resumen, eventos] = await Promise.all([
    auditoria.resumen({ desde: parametros.desde, hasta: parametros.hasta, agrupar }),
    auditoria.eventosParaReporte(parametros),
  ]);
  const votos = resumen.valoraciones || { likes: 0, dislikes: 0, motivos: [], fuentesDislike: [] };
  const totalVotos = votos.likes + votos.dislikes;
  // Mismo cálculo que la pantalla: consultas ÷ periodos de la gráfica,
  // contando desde el primer periodo con actividad.
  const serie = resumen.serie || [];
  const primera = serie.findIndex((fila) => fila.consultas + fila.descargas > 0);
  const periodosPromedio = primera === -1 ? [] : serie.slice(primera);
  const consultasPromedio = periodosPromedio.reduce((suma, fila) => suma + fila.consultas, 0);
  const [unidad, unidades] = UNIDADES[agrupar];
  const femenino = agrupar === 'hora' || agrupar === 'semana';
  const valorPromedio = periodosPromedio.length ? Math.round((consultasPromedio / periodosPromedio.length) * 10) / 10 : 0;
  const promedio = { valor: valorPromedio, unidad };
  const tiempo = resumen.tiempo || { consultas: 0, sumaMs: 0, promedioMs: resumen.tiempoPromedioMs || 0, medianaMs: 0, minimoMs: 0, maximoMs: 0 };
  const seg = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)} s`;
  const capital = (texto) => texto.charAt(0).toUpperCase() + texto.slice(1);

  // Cómo se calcula cada indicador: fórmula, fórmula con los valores reales
  // y resultado. Es lo mismo que la pantalla muestra al pasar el cursor.
  const porResultado = resumen.porResultado || [];
  const formulas = [
    {
      indicador: 'Consultas',
      filas: [
        ['Fórmula', 'Suma de las preguntas al asistente, por resultado'],
        ['Aplicada', porResultado.length
          ? `${porResultado.map((fila) => `${fila.total} ${(RESULTADOS[fila.resultado] || fila.resultado).toLowerCase()}`).join(' + ')} = ${resumen.totalConsultas}`
          : String(resumen.totalConsultas)],
        ['Resultado', `${resumen.totalConsultas} consultas`],
      ],
      nota: 'Incluye saludos y preguntas fuera de alcance.',
    },
    {
      indicador: `Promedio por ${unidad}`,
      filas: periodosPromedio.length
        ? [
          ['Fórmula', `Consultas ÷ ${unidades} contadas`],
          ['Aplicada', `${consultasPromedio} ÷ ${periodosPromedio.length} = ${valorPromedio}`],
          [`${capital(unidades)} contadas`, periodosPromedio.length === 1
            ? etiquetaPeriodo(periodosPromedio[0].periodo, agrupar)
            : `De ${etiquetaPeriodo(periodosPromedio[0].periodo, agrupar)} a ${etiquetaPeriodo(periodosPromedio[periodosPromedio.length - 1].periodo, agrupar)} (${periodosPromedio.length})`],
          ['Resultado', `${valorPromedio} consultas por ${unidad}`],
        ]
        : [['Resultado', 'Sin consultas en el periodo']],
      nota: `Desde ${femenino ? 'la primera' : 'el primer'} ${unidad} con actividad; ${femenino ? 'las' : 'los'} ${unidades} sin consultas en medio cuentan como 0.`,
    },
    {
      indicador: 'Tiempo de respuesta',
      filas: tiempo.consultas
        ? [
          ['Fórmula', 'Suma de los tiempos ÷ respuestas'],
          ['Aplicada', `${seg(tiempo.sumaMs)} ÷ ${tiempo.consultas} = ${seg(tiempo.promedioMs)}`],
          ['Resultado', `${seg(tiempo.promedioMs)} de promedio`],
          ['Mediana', seg(tiempo.medianaMs)],
          ['Más rápida / lenta', `${seg(tiempo.minimoMs)} / ${seg(tiempo.maximoMs)}`],
        ]
        : [['Resultado', 'Sin respuestas en el periodo']],
      nota: 'Solo respuestas reales (con o sin fuentes); sin saludos, fuera de alcance ni errores.',
    },
  ];
  return {
    resumen,
    eventos,
    agrupar,
    votos,
    totalVotos,
    satisfaccion: totalVotos ? votos.likes / totalVotos : null,
    promedio,
    tiempo,
    seg,
    formulas,
    periodo: descripcionPeriodo(parametros, agrupar),
    nombrePeriodo: PERIODOS[parametros.periodo] || (parametros.desde || parametros.hasta ? 'Rango personalizado' : 'Todo el historial'),
    filtros: descripcionFiltros(parametros),
    generado: formatoFechaHora.format(new Date()),
  };
}

function nombreArchivo(extension, datos) {
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: ZONA_HORARIA });
  const periodo = String(datos?.nombrePeriodo || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return `Reporte_Auditoria_${periodo ? `${periodo}_` : ''}${hoy}.${extension}`;
}

// ============================================================
// EXCEL
// ============================================================

const ARGB = (hex) => `FF${hex.replace('#', '').toUpperCase()}`;
const FUENTE = 'Calibri';
// En encabezados y pies de Excel el "&" es un código: se escribe doble.
const EMPRESA_EXCEL = EMPRESA.replace(/&/g, '&&');
const BORDE_FINO = { style: 'thin', color: { argb: ARGB(COLORES.linea) } };

// Columnas B..I de la hoja Resumen (A queda como margen).
const COLUMNAS_RESUMEN = ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];

function estiloCelda(celda, { tamano = 10, negrita = false, color = COLORES.texto, alinear = 'left', fondo = null, formato = null, cursiva = false } = {}) {
  celda.font = { name: FUENTE, size: tamano, bold: negrita, italic: cursiva, color: { argb: ARGB(color) } };
  celda.alignment = { vertical: 'middle', horizontal: alinear, wrapText: alinear === 'left' };
  if (fondo) celda.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ARGB(fondo) } };
  if (formato) celda.numFmt = formato;
}

function hojaResumen(libro, datos) {
  const hoja = libro.addWorksheet('Resumen', {
    views: [{ showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 } },
    headerFooter: { oddFooter: `&L&8${EMPRESA_EXCEL}&R&8Página &P de &N` },
  });
  hoja.getColumn('A').width = 3;
  COLUMNAS_RESUMEN.forEach((letra) => { hoja.getColumn(letra).width = 13.5; });

  // Logo y encabezado
  const logo = libro.addImage({ filename: LOGO_PNG, extension: 'png' });
  hoja.addImage(logo, { tl: { col: 1, row: 0.6 }, ext: { width: 210, height: 210 / LOGO_PROPORCION } });
  [1, 2, 3, 4].forEach((fila) => { hoja.getRow(fila).height = 18; });

  hoja.mergeCells('E2:I2');
  estiloCelda(hoja.getCell('E2'), { tamano: 18, negrita: true, alinear: 'right' });
  hoja.getCell('E2').value = 'Reporte de auditoría';
  hoja.mergeCells('E3:I3');
  estiloCelda(hoja.getCell('E3'), { tamano: 10, color: COLORES.suave, alinear: 'right' });
  hoja.getCell('E3').value = `${PLATAFORMA} · Uso de la plataforma`;

  let fila = 6;
  const lineaInfo = (etiqueta, valor) => {
    hoja.getCell(`B${fila}`).value = etiqueta;
    estiloCelda(hoja.getCell(`B${fila}`), { tamano: 9, negrita: true, color: COLORES.suave });
    hoja.mergeCells(`C${fila}:I${fila}`);
    hoja.getCell(`C${fila}`).value = valor;
    estiloCelda(hoja.getCell(`C${fila}`), { tamano: 10 });
    fila += 1;
  };
  lineaInfo('Período', datos.periodo);
  if (datos.filtros) lineaInfo('Filtros', `${datos.filtros} (solo en la hoja Actividad)`);
  lineaInfo('Cálculos', 'Fórmulas con los valores aplicados en la hoja Cálculos.');
  lineaInfo('Generado', `${datos.generado} (hora de Lima)`);
  lineaInfo('Privacidad', 'Registro anónimo: no incluye preguntas ni quién consultó o descargó.');

  // Indicadores
  fila += 1;
  const indicadores = [
    ['Consultas', datos.resumen.totalConsultas, '#,##0', 'Preguntas al asistente'],
    ['Descargas', datos.resumen.totalDescargas, '#,##0', 'Software, manuales y archivos'],
    ['Tiempo de respuesta', (datos.tiempo.promedioMs || 0) / 1000, '0.0 "s"', datos.tiempo.consultas ? `Promedio · mediana ${datos.seg(datos.tiempo.medianaMs)}` : 'Promedio por consulta'],
    ['Satisfacción', datos.satisfaccion, '0%', datos.totalVotos ? `${datos.totalVotos} respuestas valoradas` : 'Sin valoraciones aún'],
  ];
  indicadores.forEach(([etiqueta, valor, formato, nota], indice) => {
    const [ini, fin] = [COLUMNAS_RESUMEN[indice * 2], COLUMNAS_RESUMEN[indice * 2 + 1]];
    [[fila, etiqueta, { tamano: 9, negrita: true, color: COLORES.suave }],
      [fila + 1, valor ?? '—', { tamano: 20, negrita: true, formato: valor === null ? null : formato }],
      [fila + 2, nota, { tamano: 8, color: COLORES.suave }]].forEach(([f, v, estilo]) => {
      hoja.mergeCells(`${ini}${f}:${fin}${f}`);
      const celda = hoja.getCell(`${ini}${f}`);
      celda.value = v;
      estiloCelda(celda, { ...estilo, alinear: 'left', fondo: COLORES.fondo });
      celda.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    });
  });
  hoja.getRow(fila).height = 20;
  hoja.getRow(fila + 1).height = 30;
  hoja.getRow(fila + 2).height = 18;
  // Separación blanca entre tarjetas: borde blanco grueso en los lados.
  for (let f = fila; f <= fila + 2; f += 1) {
    COLUMNAS_RESUMEN.forEach((letra, i) => {
      const lado = i % 2 === 0 ? 'left' : 'right';
      hoja.getCell(`${letra}${f}`).border = { [lado]: { style: 'thick', color: { argb: 'FFFFFFFF' } } };
    });
  }
  fila += 4;

  // Tablas de ranking: nombre (B:F), total (G) y participación (H:I).
  const tabla = (titulo, encabezados, filas, { nota } = {}) => {
    fila += 1;
    hoja.mergeCells(`B${fila}:I${fila}`);
    hoja.getCell(`B${fila}`).value = titulo;
    estiloCelda(hoja.getCell(`B${fila}`), { tamano: 12, negrita: true });
    hoja.getRow(fila).height = 22;
    fila += 1;

    const pintarFila = (valores, estilo, alto = 18) => {
      hoja.mergeCells(`B${fila}:F${fila}`);
      hoja.mergeCells(`H${fila}:I${fila}`);
      const [nombre, total, parte] = valores;
      hoja.getCell(`B${fila}`).value = nombre;
      hoja.getCell(`G${fila}`).value = total;
      hoja.getCell(`H${fila}`).value = parte;
      estiloCelda(hoja.getCell(`B${fila}`), { ...estilo });
      estiloCelda(hoja.getCell(`G${fila}`), { ...estilo, alinear: 'right', formato: estilo.formatoTotal });
      estiloCelda(hoja.getCell(`H${fila}`), { ...estilo, alinear: 'right', formato: estilo.formatoParte });
      COLUMNAS_RESUMEN.forEach((letra) => { hoja.getCell(`${letra}${fila}`).border = { bottom: BORDE_FINO }; });
      hoja.getRow(fila).height = alto;
      fila += 1;
    };

    pintarFila(encabezados, { tamano: 9, negrita: true, color: COLORES.suave, fondo: COLORES.fondo });
    if (!filas.length) {
      hoja.mergeCells(`B${fila}:I${fila}`);
      hoja.getCell(`B${fila}`).value = 'Sin datos en este período.';
      estiloCelda(hoja.getCell(`B${fila}`), { tamano: 9, cursiva: true, color: COLORES.tenue });
      fila += 1;
      return;
    }
    const total = filas.reduce((suma, [, valor]) => suma + valor, 0) || 1;
    const inicio = fila;
    filas.forEach(([nombre, valor]) => pintarFila([nombre, valor, valor / total], { tamano: 10, formatoTotal: '#,##0', formatoParte: '0.0%' }));
    hoja.addConditionalFormatting({
      ref: `H${inicio}:H${fila - 1}`,
      rules: [{ type: 'dataBar', minLength: 0, maxLength: 100, cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: 1 }], color: { argb: 'FFF4A3A5' }, gradient: false }],
    });
    if (nota) {
      hoja.mergeCells(`B${fila}:I${fila}`);
      hoja.getCell(`B${fila}`).value = nota;
      estiloCelda(hoja.getCell(`B${fila}`), { tamano: 8, cursiva: true, color: COLORES.suave });
      fila += 1;
    }
  };

  const { resumen, votos } = datos;
  tabla('Calidad de las respuestas', ['Valoración', 'Respuestas', 'Participación'], [
    ['Útil', votos.likes],
    ['No útil', votos.dislikes],
  ].filter(([, total]) => total > 0));
  tabla('Motivos de respuestas no útiles', ['Motivo', 'Veces', 'Participación'],
    votos.motivos.map((m) => [MOTIVOS[m.motivo] || m.motivo, m.total]));
  tabla('Fuentes en respuestas no útiles', ['Manual o fuente citada', 'Veces', 'Participación'],
    votos.fuentesDislike.map((f) => [f.fuente, f.total]), { nota: 'Conviene revisar estos manuales o volver a indexarlos.' });
  tabla('Resultado de las consultas', ['Resultado', 'Consultas', 'Participación'],
    resumen.porResultado.map((r) => [RESULTADOS[r.resultado] || r.resultado, r.total]));
  tabla('Fuentes más citadas', ['Manual o fuente', 'Citas', 'Participación'],
    resumen.fuentes.slice(0, 10).map((f) => [f.fuente, f.total]));
  tabla('Descargas más frecuentes', ['Archivo', 'Descargas', 'Participación'],
    resumen.descargas.slice(0, 10).map((d) => [`${d.archivo} (${RECURSOS[d.recurso] || d.recurso || 'Archivo'})`, d.total]));
}

function hojaUso(libro, datos) {
  const hoja = libro.addWorksheet('Uso en el tiempo', {
    views: [{ state: 'frozen', ySplit: 3, showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  hoja.columns = [{ width: 3 }, { width: 24 }, { width: 14 }, { width: 14 }, { width: 14 }];
  hoja.mergeCells('B1:E1');
  hoja.getCell('B1').value = `Uso en el tiempo · ${AGRUPACIONES[datos.agrupar]}`;
  estiloCelda(hoja.getCell('B1'), { tamano: 14, negrita: true });
  hoja.getRow(1).height = 26;

  const encabezados = ['Período', 'Consultas', 'Descargas', 'Total'];
  encabezados.forEach((texto, i) => {
    const celda = hoja.getRow(3).getCell(i + 2);
    celda.value = texto;
    estiloCelda(celda, { tamano: 10, negrita: true, color: '#FFFFFF', fondo: COLORES.texto, alinear: i ? 'right' : 'left' });
  });
  hoja.getRow(3).height = 22;

  datos.resumen.serie.forEach((punto, i) => {
    const fila = hoja.getRow(4 + i);
    const valores = [etiquetaPeriodo(punto.periodo, datos.agrupar), punto.consultas, punto.descargas, punto.consultas + punto.descargas];
    valores.forEach((valor, j) => {
      const celda = fila.getCell(j + 2);
      celda.value = valor;
      estiloCelda(celda, { tamano: 10, alinear: j ? 'right' : 'left', formato: j ? '#,##0' : null, fondo: i % 2 ? COLORES.fondo : null, negrita: j === 3 });
      celda.border = { bottom: BORDE_FINO };
    });
  });
  const ultima = 3 + datos.resumen.serie.length;
  if (datos.resumen.serie.length) {
    hoja.addConditionalFormatting({
      ref: `E4:E${ultima}`,
      rules: [{ type: 'dataBar', minLength: 0, maxLength: 100, cfvo: [{ type: 'num', value: 0 }, { type: 'max' }], color: { argb: 'FFF4A3A5' }, gradient: false }],
    });
  }
}

function hojaActividad(libro, datos) {
  const hoja = libro.addWorksheet('Actividad', {
    views: [{ state: 'frozen', ySplit: 1 }],
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' },
    headerFooter: { oddFooter: `&L&8${EMPRESA_EXCEL} · Registro anónimo&R&8Página &P de &N` },
  });
  hoja.columns = [
    { header: 'Fecha y hora (Lima)', key: 'fecha', width: 20 },
    { header: 'Tipo', key: 'tipo', width: 12 },
    { header: 'Resultado / Recurso', key: 'resultado', width: 24 },
    { header: 'Fuentes citadas / Archivo', key: 'detalle', width: 60 },
    { header: 'Duración (s)', key: 'duracion', width: 13 },
    { header: 'Valoración', key: 'valoracion', width: 13 },
    { header: 'Motivo', key: 'motivo', width: 24 },
  ];

  const encabezado = hoja.getRow(1);
  encabezado.height = 24;
  encabezado.eachCell((celda, columna) => {
    estiloCelda(celda, { tamano: 10, negrita: true, color: '#FFFFFF', fondo: COLORES.texto, alinear: columna === 5 ? 'right' : 'left' });
  });

  datos.eventos.forEach((evento, i) => {
    const esConsulta = evento.tipo === 'consulta';
    const fila = hoja.addRow({
      // Excel no guarda zona horaria: se escribe la hora de Lima como fecha "local".
      fecha: new Date(new Date(evento.fecha).getTime() - DESFASE_LIMA_MS),
      tipo: TIPOS[evento.tipo] || evento.tipo,
      resultado: esConsulta ? RESULTADOS[evento.resultado] || evento.resultado : RECURSOS[evento.recurso] || evento.recurso,
      detalle: esConsulta ? (evento.fuentes || []).join(', ') || 'Sin fuentes citadas' : evento.archivo || '',
      duracion: Number(evento.duracionMs || 0) / 1000,
      valoracion: esConsulta ? valoracionTexto(evento) : '',
      motivo: evento.valoracion?.valor === 'dislike' ? MOTIVOS[evento.valoracion.motivo] || '' : '',
    });
    fila.eachCell({ includeEmpty: true }, (celda, columna) => {
      estiloCelda(celda, {
        tamano: 10,
        fondo: i % 2 ? COLORES.fondo : null,
        alinear: columna === 5 ? 'right' : 'left',
        formato: columna === 1 ? 'dd/mm/yyyy hh:mm' : columna === 5 ? '0.0' : null,
        color: columna === 2 ? (esConsulta ? COLORES.consultas : COLORES.descargas)
          : columna === 6 ? (evento.valoracion?.valor === 'like' ? COLORES.util : COLORES.noUtil)
            : columna === 4 && esConsulta && !(evento.fuentes || []).length ? COLORES.tenue : COLORES.texto,
        negrita: columna === 2 || columna === 6,
      });
      celda.border = { bottom: BORDE_FINO };
      if (columna >= 6) celda.alignment = { ...celda.alignment, indent: 1 };
    });
  });
  [6, 7].forEach((columna) => {
    encabezado.getCell(columna).alignment = { ...encabezado.getCell(columna).alignment, indent: 1 };
  });

  hoja.autoFilter = { from: 'A1', to: `G${Math.max(datos.eventos.length + 1, 1)}` };
  if (datos.eventos.length >= auditoria.LIMITE_EXPORTACION) {
    const nota = hoja.addRow([`Se muestran los ${auditoria.LIMITE_EXPORTACION.toLocaleString('es-PE')} eventos más recientes. Acota el rango de fechas para ver el resto.`]);
    estiloCelda(nota.getCell(1), { tamano: 9, cursiva: true, color: COLORES.suave });
  }
}
// Hoja "Cálculos": cómo se obtiene cada indicador, en lista (fórmula,
// fórmula con los valores reales y resultado), igual que en la pantalla.
function hojaCalculos(libro, datos) {
  const hoja = libro.addWorksheet('Cálculos', {
    views: [{ showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  hoja.columns = [{ width: 3 }, { width: 22 }, { width: 70 }];
  hoja.mergeCells('B1:C1');
  hoja.getCell('B1').value = 'Cómo se calculan los indicadores';
  estiloCelda(hoja.getCell('B1'), { tamano: 14, negrita: true });
  hoja.getRow(1).height = 26;
  hoja.mergeCells('B2:C2');
  hoja.getCell('B2').value = `Período: ${datos.periodo}`;
  estiloCelda(hoja.getCell('B2'), { tamano: 10, color: COLORES.suave });

  let fila = 4;
  for (const { indicador, filas, nota } of datos.formulas) {
    hoja.mergeCells(`B${fila}:C${fila}`);
    hoja.getCell(`B${fila}`).value = indicador;
    estiloCelda(hoja.getCell(`B${fila}`), { tamano: 11, negrita: true, color: '#FFFFFF', fondo: COLORES.texto });
    hoja.getRow(fila).height = 20;
    fila += 1;
    filas.forEach(([clave, valor], i) => {
      const celdaClave = hoja.getCell(`B${fila}`);
      const celdaValor = hoja.getCell(`C${fila}`);
      celdaClave.value = clave;
      celdaValor.value = valor;
      const fondo = i % 2 ? COLORES.fondo : null;
      estiloCelda(celdaClave, { tamano: 10, negrita: true, color: COLORES.suave, fondo });
      estiloCelda(celdaValor, { tamano: 10, negrita: clave === 'Aplicada' || clave === 'Resultado', fondo });
      celdaClave.border = { bottom: BORDE_FINO };
      celdaValor.border = { bottom: BORDE_FINO };
      fila += 1;
    });
    if (nota) {
      hoja.mergeCells(`B${fila}:C${fila}`);
      hoja.getCell(`B${fila}`).value = nota;
      estiloCelda(hoja.getCell(`B${fila}`), { tamano: 9, color: COLORES.suave });
      hoja.getCell(`B${fila}`).alignment = { wrapText: true, vertical: 'top' };
      hoja.getRow(fila).height = 28;
      fila += 1;
    }
    fila += 1;
  }
}

async function generarExcel(parametros = {}) {
  const datos = await reunirDatos(parametros);
  const libro = new ExcelJS.Workbook();
  libro.creator = PLATAFORMA;
  libro.company = EMPRESA;
  libro.title = 'Reporte de auditoría';
  libro.created = new Date();

  hojaResumen(libro, datos);
  hojaUso(libro, datos);
  hojaCalculos(libro, datos);
  hojaActividad(libro, datos);

  return { buffer: await libro.xlsx.writeBuffer(), nombre: nombreArchivo('xlsx', datos) };
}

// ============================================================
// PDF
// ============================================================

const PAGINA = { ancho: 841.89, alto: 595.28, margen: 34 };
const ANCHO_UTIL = PAGINA.ancho - PAGINA.margen * 2;
const PIE = 24;
const SEPARACION = 22;
const ALTO_FILA_BARRA = 26;

function recortar(doc, texto, ancho) {
  const valor = String(texto ?? '');
  if (doc.widthOfString(valor) <= ancho) return valor;
  let corto = valor;
  while (corto.length > 1 && doc.widthOfString(`${corto}…`) > ancho) corto = corto.slice(0, -1);
  return `${corto.trimEnd()}…`;
}

function numero(valor) {
  return Number(valor || 0).toLocaleString('es-PE');
}

// A4 horizontal: cada página reparte su espacio para ocupar todo el ancho y
// el alto disponibles.
class ReportePdf {
  constructor(datos) {
    this.datos = datos;
    this.doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margins: { top: PAGINA.margen, bottom: PAGINA.margen, left: PAGINA.margen, right: PAGINA.margen },
      bufferPages: true,
      info: { Title: 'Reporte de auditoría', Author: PLATAFORMA, Subject: `Uso de la plataforma · ${datos.periodo}`, Creator: PLATAFORMA },
    });
    this.y = PAGINA.margen;
  }

  get limite() {
    return PAGINA.alto - PAGINA.margen - PIE;
  }

  texto(contenido, x, y, { tamano = 9, color = COLORES.texto, negrita = false, ancho, alinear = 'left' } = {}) {
    this.doc.font(negrita ? 'Helvetica-Bold' : 'Helvetica').fontSize(tamano).fillColor(color)
      .text(contenido, x, y, { width: ancho, align: alinear, lineBreak: Boolean(ancho) && alinear !== 'left' ? false : Boolean(ancho) });
  }

  nuevaPagina() {
    this.doc.addPage();
    this.y = PAGINA.margen;
    this.encabezadoContinuacion();
  }

  // ---------- Encabezados ----------

  encabezado() {
    const { doc, datos } = this;
    const anchoLogo = 138;
    const altoLogo = anchoLogo / LOGO_PROPORCION;
    SVGtoPDF(doc, LOGO_SVG, PAGINA.margen, this.y, { width: anchoLogo, height: altoLogo, preserveAspectRatio: 'xMinYMin meet' });

    const x = PAGINA.margen + anchoLogo + 24;
    const ancho = ANCHO_UTIL - anchoLogo - 24;
    this.texto('Reporte de auditoría', x, this.y, { tamano: 19, negrita: true, ancho, alinear: 'right' });
    this.texto(`${PLATAFORMA} · Uso de la plataforma`, x, this.y + 24, { tamano: 9, color: COLORES.suave, ancho, alinear: 'right' });
    const detalle = [`Período: ${datos.periodo}`, `Generado: ${datos.generado} (hora de Lima)`];
    if (datos.filtros) detalle.push(`Filtros del detalle: ${datos.filtros}`);
    this.texto(detalle.join('   ·   '), x, this.y + 37, { tamano: 8, color: COLORES.suave, ancho, alinear: 'right' });
    this.y += Math.max(altoLogo, 48) + 10;

    doc.moveTo(PAGINA.margen, this.y).lineTo(PAGINA.ancho - PAGINA.margen, this.y).lineWidth(0.6).strokeColor(COLORES.linea).stroke();
    this.y += 14;
  }

  encabezadoContinuacion() {
    const anchoLogo = 70;
    SVGtoPDF(this.doc, LOGO_SVG, PAGINA.margen, this.y, { width: anchoLogo, height: anchoLogo / LOGO_PROPORCION, preserveAspectRatio: 'xMinYMin meet' });
    this.texto(`Reporte de auditoría · ${this.datos.periodo}`, PAGINA.margen + anchoLogo + 12, this.y + 7, { tamano: 8.5, color: COLORES.suave, ancho: ANCHO_UTIL - anchoLogo - 12, alinear: 'right' });
    this.y += anchoLogo / LOGO_PROPORCION + 14;
  }

  tituloBloque(texto, subtitulo, x, y, ancho) {
    this.texto(texto, x, y, { tamano: 11.5, negrita: true, ancho, alinear: 'left' });
    if (!subtitulo) return y + 20;
    this.texto(subtitulo, x, y + 15, { tamano: 7.8, color: COLORES.suave, ancho });
    return y + 32;
  }

  // ---------- Indicadores ----------

  indicadores() {
    const { datos } = this;
    const separacion = 12;
    const tarjetas = [
      ['CONSULTAS', numero(datos.resumen.totalConsultas), 'Preguntas al asistente'],
      ['DESCARGAS', numero(datos.resumen.totalDescargas), 'Software y documentos'],
      [`PROMEDIO POR ${datos.promedio.unidad.toUpperCase()}`, String(datos.promedio.valor), `Consultas por ${datos.promedio.unidad}`],
      ['TIEMPO DE RESPUESTA', datos.seg(datos.tiempo.promedioMs), datos.tiempo.consultas ? `Promedio · mediana ${datos.seg(datos.tiempo.medianaMs)}` : 'Promedio por consulta'],
      ['SATISFACCIÓN', datos.satisfaccion === null ? '—' : `${Math.round(datos.satisfaccion * 100)} %`,
        datos.totalVotos ? `${numero(datos.totalVotos)} respuestas valoradas` : 'Sin valoraciones aún'],
    ];
    const ancho = (ANCHO_UTIL - separacion * (tarjetas.length - 1)) / tarjetas.length;
    const alto = 62;
    tarjetas.forEach(([etiqueta, valor, nota], i) => {
      const x = PAGINA.margen + i * (ancho + separacion);
      this.doc.roundedRect(x, this.y, ancho, alto, 6).fill(COLORES.fondo);
      this.texto(etiqueta, x + 14, this.y + 11, { tamano: 7, negrita: true, color: COLORES.suave });
      const colorValor = etiqueta === 'SATISFACCIÓN' && datos.satisfaccion !== null ? COLORES.util : COLORES.texto;
      this.texto(valor, x + 14, this.y + 23, { tamano: 20, negrita: true, color: colorValor });
      this.doc.font('Helvetica').fontSize(7.4);
      this.texto(recortar(this.doc, nota, ancho - 28), x + 14, this.y + 47, { tamano: 7.4, color: COLORES.suave });
    });
    this.y += alto + 8;
    // Cómo se calcula cada indicador: tres columnas con la fórmula, la
    // fórmula con los valores reales y el resultado (como en la pantalla).
    const columnas = datos.formulas.length;
    const sepCol = 14;
    const anchoCol = (ANCHO_UTIL - sepCol * (columnas - 1)) / columnas;
    const anchoClave = 70;
    const inicioY = this.y + 4;
    let maxY = inicioY;
    datos.formulas.forEach(({ indicador, filas, nota }, i) => {
      const x = PAGINA.margen + i * (anchoCol + sepCol);
      let y = inicioY;
      this.texto(`¿Cómo se calcula? · ${indicador}`, x, y, { tamano: 7.6, negrita: true, color: COLORES.texto });
      y += 12;
      for (const [clave, valor] of filas) {
        this.doc.font('Helvetica').fontSize(7.2);
        const altoValor = this.doc.heightOfString(valor, { width: anchoCol - anchoClave });
        this.doc.font('Helvetica-Bold').fontSize(7.2).fillColor(COLORES.suave).text(clave, x, y, { width: anchoClave - 6 });
        this.doc.font(clave === 'Aplicada' ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.2).fillColor(COLORES.texto)
          .text(valor, x + anchoClave, y, { width: anchoCol - anchoClave });
        y += Math.max(altoValor, 9) + 2;
      }
      if (nota) {
        this.doc.font('Helvetica').fontSize(6.8);
        const altoNota = this.doc.heightOfString(nota, { width: anchoCol });
        this.doc.fillColor(COLORES.tenue).text(nota, x, y + 1, { width: anchoCol });
        y += altoNota + 3;
      }
      maxY = Math.max(maxY, y);
    });
    this.y = maxY;
    this.y += 12;
  }

  // ---------- Gráficos ----------

  graficoUso(x, y, ancho, alto) {
    const { doc, datos } = this;
    const serie = datos.resumen.serie || [];
    let cursor = this.tituloBloque('Uso en el tiempo', `${AGRUPACIONES[datos.agrupar]} · consultas al asistente y descargas`, x, y, ancho);
    if (!serie.length) {
      this.texto('Sin actividad en este período.', x, cursor, { tamano: 9, color: COLORES.tenue });
      return;
    }

    const altoLeyenda = 16;
    const altoEtiquetas = 16;
    const altoGrafico = y + alto - cursor - altoLeyenda - altoEtiquetas - 4;
    const ejeX = 30;
    const x0 = x + ejeX;
    const anchoGrafico = ancho - ejeX;
    const maximo = Math.max(...serie.map((p) => p.consultas + p.descargas), 1);
    const redondeo = maximo > 20 ? 5 : 1;
    const paso = Math.max(1, Math.ceil(maximo / 5 / redondeo) * redondeo);
    // Deja aire sobre la barra más alta.
    const tope = paso * (Math.floor(maximo / paso) + 1);
    const yBase = cursor + altoGrafico;

    for (let valor = 0; valor <= tope; valor += paso) {
      const yLinea = yBase - (valor / tope) * altoGrafico;
      doc.moveTo(x0, yLinea).lineTo(x0 + anchoGrafico, yLinea).lineWidth(0.5).strokeColor(valor ? COLORES.linea : COLORES.tenue).stroke();
      this.texto(numero(valor), x, yLinea - 3.5, { tamano: 7, color: COLORES.suave, ancho: ejeX - 6, alinear: 'right' });
    }

    const ranura = anchoGrafico / serie.length;
    const barra = Math.min(34, ranura * 0.64);
    const cadaCuanto = Math.ceil(serie.length / 16);
    serie.forEach((punto, i) => {
      const xBarra = x0 + i * ranura + (ranura - barra) / 2;
      const altoConsultas = (punto.consultas / tope) * altoGrafico;
      const altoDescargas = (punto.descargas / tope) * altoGrafico;
      if (altoConsultas > 0) doc.rect(xBarra, yBase - altoConsultas, barra, altoConsultas).fill(COLORES.consultas);
      if (altoDescargas > 0) doc.rect(xBarra, yBase - altoConsultas - altoDescargas, barra, altoDescargas).fill(COLORES.descargas);
      if (i % cadaCuanto === 0) {
        this.texto(etiquetaPeriodo(punto.periodo, datos.agrupar), x0 + i * ranura - 12, yBase + 5, { tamano: 6.8, color: COLORES.suave, ancho: ranura + 24, alinear: 'center' });
      }
    });
    cursor = yBase + altoEtiquetas + 4;
    this.leyenda([[COLORES.consultas, 'Consultas'], [COLORES.descargas, 'Descargas']], x, cursor);
  }

  leyenda(items, x, y) {
    let actual = x;
    items.forEach(([color, texto]) => {
      this.doc.circle(actual + 3.5, y + 4, 3.5).fill(color);
      this.texto(texto, actual + 11, y, { tamano: 8, color: COLORES.suave });
      this.doc.font('Helvetica').fontSize(8);
      actual += 11 + this.doc.widthOfString(texto) + 18;
    });
  }

  // Barras horizontales: etiqueta arriba, barra y total debajo.
  barras(x, y, ancho, filas, color, vacio, maxFilas = Infinity) {
    const visibles = filas.slice(0, maxFilas);
    if (!visibles.length) {
      this.texto(vacio, x, y, { tamano: 8.5, color: COLORES.tenue, ancho });
      return y + 18;
    }
    const maximo = Math.max(...visibles.map((f) => f.total), 1);
    let actual = y;
    visibles.forEach((fila) => {
      this.doc.font('Helvetica').fontSize(8.5);
      this.texto(recortar(this.doc, fila.etiqueta, ancho - 44), x, actual, { tamano: 8.5 });
      this.texto(numero(fila.total), x, actual, { tamano: 8.5, negrita: true, ancho, alinear: 'right' });
      const anchoBarra = ancho - 44;
      this.doc.roundedRect(x, actual + 13, anchoBarra, 5, 2.5).fill(COLORES.fondo);
      this.doc.roundedRect(x, actual + 13, Math.max(4, (fila.total / maximo) * anchoBarra), 5, 2.5).fill(color);
      actual += ALTO_FILA_BARRA;
    });
    return actual;
  }

  calidad(x, y, ancho, alto) {
    const { doc, datos } = this;
    const { votos } = datos;
    let cursor = this.tituloBloque('Calidad de las respuestas', 'Valoración que el personal da a las respuestas', x, y, ancho);

    // Anillo y cifras a su derecha
    const radio = 44;
    const cx = x + radio + 8;
    const cy = cursor + radio + 6;
    if (!datos.totalVotos) {
      doc.circle(cx, cy, radio).lineWidth(12).strokeColor(COLORES.fondo).stroke();
      this.texto('—', cx - 30, cy - 9, { tamano: 18, negrita: true, ancho: 60, alinear: 'center' });
    } else {
      const proporcion = datos.satisfaccion;
      const arco = (desde, hasta, color) => {
        if (hasta - desde <= 0) return;
        if (hasta - desde >= 0.9999) {
          doc.circle(cx, cy, radio).lineWidth(12).strokeColor(color).stroke();
          return;
        }
        const a0 = -Math.PI / 2 + desde * 2 * Math.PI;
        const a1 = -Math.PI / 2 + hasta * 2 * Math.PI;
        const grande = hasta - desde > 0.5 ? 1 : 0;
        doc.path(`M ${cx + radio * Math.cos(a0)} ${cy + radio * Math.sin(a0)} A ${radio} ${radio} 0 ${grande} 1 ${cx + radio * Math.cos(a1)} ${cy + radio * Math.sin(a1)}`)
          .lineWidth(12).strokeColor(color).stroke();
      };
      arco(0, proporcion, COLORES.util);
      arco(proporcion, 1, COLORES.noUtil);
      this.texto(`${Math.round(proporcion * 100)} %`, cx - 34, cy - 11, { tamano: 17, negrita: true, ancho: 68, alinear: 'center' });
      this.texto('útiles', cx - 34, cy + 8, { tamano: 7.5, color: COLORES.suave, ancho: 68, alinear: 'center' });
    }

    const xCifras = x + radio * 2 + 34;
    const anchoCifras = ancho - (xCifras - x);
    [[COLORES.util, 'Útiles', votos.likes], [COLORES.noUtil, 'No útiles', votos.dislikes]].forEach(([color, texto, total], i) => {
      const yFila = cy - 34 + i * 34;
      doc.circle(xCifras + 4, yFila + 9, 4).fill(color);
      this.texto(texto, xCifras + 14, yFila + 4, { tamano: 9, color: COLORES.suave });
      this.texto(numero(total), xCifras + 14, yFila + 4, { tamano: 15, negrita: true, color, ancho: anchoCifras - 14, alinear: 'right' });
    });
    if (datos.resumen.totalConsultas) {
      this.texto(`${numero(datos.totalVotos)} de ${numero(datos.resumen.totalConsultas)} consultas valoradas`, xCifras, cy + 36, { tamano: 7.8, color: COLORES.suave, ancho: anchoCifras });
    }
    cursor = cy + radio + 22;

    // Motivos debajo, con las filas que quepan en el alto disponible.
    this.texto('Motivos de respuestas no útiles', x, cursor, { tamano: 10, negrita: true });
    cursor += 18;
    const motivos = votos.motivos.map((m) => ({ etiqueta: MOTIVOS[m.motivo] || m.motivo, total: m.total }));
    const caben = Math.max(1, Math.floor((y + alto - cursor) / ALTO_FILA_BARRA));
    this.barras(x, cursor, ancho, motivos, COLORES.noUtil, 'Ninguna respuesta marcada como no útil.', caben);
  }

  // Panel de ranking dentro de una celda de la cuadrícula.
  panelRanking(bloque, x, y, ancho, alto) {
    const cursor = this.tituloBloque(bloque.titulo, bloque.subtitulo, x, y, ancho);
    const caben = Math.max(1, Math.floor((y + alto - cursor) / ALTO_FILA_BARRA));
    this.barras(x, cursor, ancho, bloque.filas, bloque.color, bloque.vacio, Math.min(caben, 8));
  }

  cuadricula(bloques, columnas = 3) {
    const filas = Math.ceil(bloques.length / columnas);
    const anchoCelda = (ANCHO_UTIL - SEPARACION * (columnas - 1)) / columnas;
    const altoCelda = (this.limite - this.y - SEPARACION * (filas - 1)) / filas;
    bloques.forEach((bloque, i) => {
      const columna = i % columnas;
      const fila = Math.floor(i / columnas);
      const x = PAGINA.margen + columna * (anchoCelda + SEPARACION);
      const y = this.y + fila * (altoCelda + SEPARACION);
      if (fila > 0 && columna === 0) {
        this.doc.moveTo(PAGINA.margen, y - SEPARACION / 2).lineTo(PAGINA.ancho - PAGINA.margen, y - SEPARACION / 2).lineWidth(0.5).strokeColor(COLORES.linea).stroke();
      }
      this.panelRanking(bloque, x, y, anchoCelda, altoCelda);
    });
    this.y = this.limite;
  }

  // ---------- Tabla de actividad ----------

  actividad() {
    const { doc, datos } = this;
    const maximo = 60;
    const eventos = datos.eventos.slice(0, maximo);
    this.y = this.tituloBloque('Actividad reciente',
      datos.eventos.length > maximo
        ? `Los ${maximo} eventos más recientes de ${numero(datos.eventos.length)}. El detalle completo está en el reporte Excel.`
        : `${numero(datos.eventos.length)} eventos en el período.`,
      PAGINA.margen, this.y, ANCHO_UTIL);

    const fijas = { fecha: 82, tipo: 64, resultado: 132, tiempo: 54, valoracion: 70, motivo: 124 };
    const columnas = [
      { titulo: 'Fecha', ancho: fijas.fecha },
      { titulo: 'Tipo', ancho: fijas.tipo },
      { titulo: 'Resultado / Recurso', ancho: fijas.resultado },
      { titulo: 'Fuentes citadas / Archivo', ancho: ANCHO_UTIL - Object.values(fijas).reduce((a, b) => a + b, 0) },
      { titulo: 'Tiempo', ancho: fijas.tiempo, derecha: true },
      { titulo: 'Valoración', ancho: fijas.valoracion },
      { titulo: 'Motivo', ancho: fijas.motivo },
    ];
    const altoFila = 20;

    const cabecera = () => {
      doc.rect(PAGINA.margen, this.y, ANCHO_UTIL, altoFila).fill(COLORES.fondo);
      let x = PAGINA.margen;
      columnas.forEach((col) => {
        this.texto(col.titulo.toUpperCase(), x + 7, this.y + 7, { tamano: 6.8, negrita: true, color: COLORES.suave, ancho: col.ancho - 14, alinear: col.derecha ? 'right' : 'left' });
        x += col.ancho;
      });
      this.y += altoFila;
    };

    if (!eventos.length) {
      this.texto('No hay eventos con estos filtros.', PAGINA.margen, this.y, { tamano: 9, color: COLORES.tenue });
      return;
    }

    cabecera();
    eventos.forEach((evento) => {
      if (this.y + altoFila > this.limite) {
        this.nuevaPagina();
        cabecera();
      }
      const esConsulta = evento.tipo === 'consulta';
      const voto = evento.valoracion?.valor;
      const celdas = [
        [formatoFechaTabla.format(new Date(evento.fecha)).replace(',', ''), COLORES.texto, false],
        [TIPOS[evento.tipo] || evento.tipo, esConsulta ? COLORES.consultas : COLORES.descargas, true],
        [esConsulta ? RESULTADOS[evento.resultado] || evento.resultado : RECURSOS[evento.recurso] || evento.recurso, COLORES.texto, false],
        [esConsulta ? ((evento.fuentes || []).join(', ') || 'Sin fuentes citadas') : evento.archivo || '',
          esConsulta && !(evento.fuentes || []).length ? COLORES.tenue : COLORES.texto, false],
        [`${(Number(evento.duracionMs || 0) / 1000).toFixed(1)} s`, COLORES.texto, false],
        [esConsulta ? valoracionTexto(evento) || '—' : '—',
          voto === 'like' ? COLORES.util : voto === 'dislike' ? COLORES.noUtil : COLORES.tenue, Boolean(voto)],
        [voto === 'dislike' ? MOTIVOS[evento.valoracion.motivo] || '—' : '', COLORES.texto, false],
      ];
      let x = PAGINA.margen;
      celdas.forEach(([valor, color, negrita], i) => {
        const col = columnas[i];
        doc.font(negrita ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
        this.texto(recortar(doc, valor, col.ancho - 14), x + 7, this.y + 6, { tamano: 8, color, negrita, ancho: col.ancho - 14, alinear: col.derecha ? 'right' : 'left' });
        x += col.ancho;
      });
      this.y += altoFila;
      doc.moveTo(PAGINA.margen, this.y).lineTo(PAGINA.margen + ANCHO_UTIL, this.y).lineWidth(0.4).strokeColor(COLORES.linea).stroke();
    });
  }

  pies() {
    const { doc } = this;
    const { start, count } = doc.bufferedPageRange();
    for (let i = start; i < start + count; i += 1) {
      doc.switchToPage(i);
      const y = PAGINA.alto - PAGINA.margen - 9;
      doc.moveTo(PAGINA.margen, y - 7).lineTo(PAGINA.ancho - PAGINA.margen, y - 7).lineWidth(0.5).strokeColor(COLORES.linea).stroke();
      // Se escribe dentro del margen inferior: sin esto pdfkit agregaría una página.
      const margenInferior = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      this.texto(`${EMPRESA} · Registro anónimo de uso`, PAGINA.margen, y, { tamano: 7, color: COLORES.suave });
      this.texto(`Página ${i + 1} de ${count}`, PAGINA.margen, y, { tamano: 7, color: COLORES.suave, ancho: ANCHO_UTIL, alinear: 'right' });
      doc.page.margins.bottom = margenInferior;
    }
  }

  construir() {
    const { datos } = this;
    const { resumen, votos } = datos;

    // Página 1: indicadores, uso en el tiempo y calidad de las respuestas.
    this.encabezado();
    this.indicadores();
    const altoResto = this.limite - this.y;
    const anchoUso = Math.round(ANCHO_UTIL * 0.62);
    const anchoCalidad = ANCHO_UTIL - anchoUso - SEPARACION * 1.5;
    this.graficoUso(PAGINA.margen, this.y, anchoUso, altoResto);
    const xCalidad = PAGINA.margen + anchoUso + SEPARACION * 1.5;
    this.doc.moveTo(xCalidad - SEPARACION * 0.75, this.y).lineTo(xCalidad - SEPARACION * 0.75, this.limite).lineWidth(0.5).strokeColor(COLORES.linea).stroke();
    this.calidad(xCalidad, this.y, anchoCalidad, altoResto);

    // Página 2: rankings en cuadrícula de 3 x 2.
    this.nuevaPagina();
    this.cuadricula([
      {
        titulo: 'Fuentes más citadas',
        subtitulo: 'Manuales y fuentes que más usa el asistente',
        filas: resumen.fuentes.slice(0, 10).map((f) => ({ etiqueta: f.fuente, total: f.total })),
        color: COLORES.consultas,
        vacio: 'El asistente aún no ha citado fuentes.',
      },
      {
        titulo: 'Fuentes en respuestas no útiles',
        subtitulo: 'Conviene revisar estos manuales o volver a indexarlos',
        filas: votos.fuentesDislike.map((f) => ({ etiqueta: f.fuente, total: f.total })),
        color: COLORES.noUtil,
        vacio: 'Sin fuentes en respuestas no útiles.',
      },
      {
        titulo: 'Resultado de las consultas',
        subtitulo: 'Cómo terminó cada consulta al asistente',
        filas: resumen.porResultado.map((r) => ({ etiqueta: RESULTADOS[r.resultado] || r.resultado, total: r.total })),
        color: COLORES.texto,
        vacio: 'Sin consultas registradas.',
      },
      {
        titulo: 'Descargas más frecuentes',
        subtitulo: 'Software, manuales y archivos',
        filas: resumen.descargas.slice(0, 10).map((d) => ({ etiqueta: `${d.archivo} · ${RECURSOS[d.recurso] || d.recurso || 'Archivo'}`, total: d.total })),
        color: COLORES.descargas,
        vacio: 'Sin descargas registradas.',
      },
      {
        titulo: 'Consultas por mes',
        subtitulo: 'Últimos meses con actividad',
        filas: (resumen.porMes || []).slice(-8).map((m) => ({ etiqueta: etiquetaPeriodo(`${m.mes}-01`, 'mes'), total: m.consultas })),
        color: COLORES.consultas,
        vacio: 'Sin consultas registradas.',
      },
      {
        titulo: 'Descargas por mes',
        subtitulo: 'Últimos meses con actividad',
        filas: (resumen.porMes || []).slice(-8).map((m) => ({ etiqueta: etiquetaPeriodo(`${m.mes}-01`, 'mes'), total: m.descargas })),
        color: COLORES.descargas,
        vacio: 'Sin descargas registradas.',
      },
    ]);

    // Páginas siguientes: detalle de actividad a todo el ancho.
    this.nuevaPagina();
    this.actividad();
    this.pies();
    this.doc.end();
  }
}

async function generarPdf(parametros = {}) {
  const datos = await reunirDatos(parametros);
  const reporte = new ReportePdf(datos);
  const partes = [];
  reporte.doc.on('data', (parte) => partes.push(parte));
  const terminado = new Promise((resolve, reject) => {
    reporte.doc.on('end', resolve);
    reporte.doc.on('error', reject);
  });
  reporte.construir();
  await terminado;
  return { buffer: Buffer.concat(partes), nombre: nombreArchivo('pdf', datos) };
}

module.exports = { generarExcel, generarPdf };
