import { useCallback, useEffect, useState } from 'react';
import { FaFilePdf } from 'react-icons/fa';
import { PiMicrosoftExcelLogoFill } from 'react-icons/pi';
import { FiActivity, FiClock, FiInfo, FiLock, FiDownloadCloud, FiMessageSquare, FiRefreshCw, FiSearch, FiThumbsDown, FiThumbsUp, FiTrendingUp } from 'react-icons/fi';
import { apiFetch, apiJson } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import OilLoader from '../components/common/OilLoader';
import GraficaUsoAuditoria from '../components/GraficaUsoAuditoria';
import SugerenciasAuditoria from '../components/SugerenciasAuditoria';
import CalidadAsistente from '../components/CalidadAsistente';

// Registro de auditoría: consultas al asistente y descargas de software,
// manuales y archivos. Solo lo ve el Administrador.

const RESULTADOS = {
  con_fuentes: 'Respondida con fuentes',
  sin_fuentes: 'Sin fuentes',
  fuera_de_alcance: 'Fuera de alcance',
  saludo: 'Saludo',
  error: 'Error',
  cancelada: 'Cancelada',
  rechazada: 'Rechazada',
};

// Color del punto de cada resultado: verde si respondió con fuentes, ámbar si
// conviene revisarla y gris si no es una consulta técnica. El rojo y el azul
// quedan reservados para Consultas y Descargas en toda la pantalla.
const ESTADO_RESULTADO = {
  con_fuentes: 'ok',
  sin_fuentes: 'revisar',
  error: 'revisar',
  rechazada: 'revisar',
};

function Resultado({ valor }) {
  return (
    <span className={`auditoria__estado auditoria__estado--${ESTADO_RESULTADO[valor] || 'neutro'}`}>
      {RESULTADOS[valor] || valor}
    </span>
  );
}

// Motivos fijos que el usuario elige al marcar "no útil" en el chat.
const MOTIVOS = {
  incorrecta: 'Incorrecta',
  incompleta: 'Incompleta',
  fuente_equivocada: 'Fuente equivocada',
  no_entendio: 'No entendió la pregunta',
  sin_motivo: 'Sin motivo indicado',
};

function Valoracion({ valoracion }) {
  if (!valoracion?.valor) return <span className="auditoria__tenue">Sin valorar</span>;
  const util = valoracion.valor === 'like';
  return (
    <span className={`auditoria__voto auditoria__voto--${util ? 'like' : 'dislike'}`}>
      {util ? <FiThumbsUp aria-hidden="true" /> : <FiThumbsDown aria-hidden="true" />}
      {util ? 'Útil' : 'No útil'}
      {!util && valoracion.motivo && <small>{MOTIVOS[valoracion.motivo] || valoracion.motivo}</small>}
    </span>
  );
}

const RECURSOS = {
  software: 'Software',
  manual: 'Manual',
  archivo: 'Archivo',
};

const hoyEnLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

// Fecha YYYY-MM-DD desplazada `dias` días (cálculo en UTC: sin saltos por zona).
function sumarDias(fecha, dias) {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

// Periodos de la parte superior. El nombre de cada botón es el RANGO de
// tiempo que se muestra (antes "Día" mostraba 30 días y "Mes" 12 meses, y se
// confundía con la agrupación). Cada uno fija Desde/Hasta, que filtra TODA la
// pantalla (tarjetas, calidad, rankings y actividad), y cómo se agrupa la
// gráfica.
const PERIODOS = [
  { id: 'hoy', etiqueta: 'Hoy', ayuda: 'Hoy completo (00:00 a 23:59), hora por hora', agrupar: 'hora', rango: (hoy) => ({ desde: hoy, hasta: hoy }) },
  { id: '7dias', etiqueta: '7 días', ayuda: 'Últimos 7 días contando hoy, día por día', agrupar: 'dia', rango: (hoy) => ({ desde: sumarDias(hoy, -6), hasta: hoy }) },
  { id: '30dias', etiqueta: '30 días', ayuda: 'Últimos 30 días contando hoy, día por día', agrupar: 'dia', rango: (hoy) => ({ desde: sumarDias(hoy, -29), hasta: hoy }) },
  {
    id: '12meses',
    etiqueta: '12 meses',
    ayuda: 'Últimos 12 meses contando el actual, mes por mes',
    agrupar: 'mes',
    rango: (hoy) => {
      const d = new Date(`${hoy.slice(0, 7)}-01T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() - 11);
      return { desde: d.toISOString().slice(0, 10), hasta: hoy };
    },
  },
  { id: 'todo', etiqueta: 'Todo', ayuda: 'Desde que se activó el registro', agrupar: null, rango: () => ({ desde: '', hasta: '' }) },
];

// "16 dic 2026" a partir de YYYY-MM-DD, para mostrar el rango exacto.
const fechaLegible = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const NOMBRE_AGRUPACION = { hora: 'hora por hora', dia: 'día por día', semana: 'semana por semana', mes: 'mes por mes' };

// Días que abarca el rango filtrado (null si no hay fecha de inicio).
function diasDelRango({ desde, hasta }) {
  if (!desde) return null;
  const fin = hasta || hoyEnLima();
  return Math.round((Date.parse(`${fin}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86400000) + 1;
}

// Agrupación automática según el largo del rango.
function agrupacionAutomatica(dias) {
  if (dias === null) return 'mes';
  if (dias <= 2) return 'hora';
  if (dias <= 31) return 'dia';
  if (dias <= 190) return 'semana';
  return 'mes';
}

const formatoFecha = new Intl.DateTimeFormat('es-PE', {
  timeZone: 'America/Lima',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const segundos = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)} s`;

function UsoAuditoria({ token }) {
  const [filtros, setFiltros] = useState({ desde: '', hasta: '', tipo: '', valoracion: '', q: '' });
  const [aplicados, setAplicados] = useState({ desde: '', hasta: '', tipo: '', valoracion: '', q: '' });
  const [pagina, setPagina] = useState(1);
  // Periodo elegido arriba; 'personalizado' cuando se usan Desde/Hasta a mano.
  const [periodo, setPeriodo] = useState('todo');
  const [resumen, setResumen] = useState(null);
  const [listado, setListado] = useState({ eventos: [], total: 0, paginas: 1 });
  const [cargando, setCargando] = useState(true);
  const [actualizando, setActualizando] = useState(false);
  const [exportando, setExportando] = useState('');
  const [error, setError] = useState('');
  const [actualizadoEn, setActualizadoEn] = useState(null);
  const { notificarExito } = useNotification();

  const periodoActual = PERIODOS.find(({ id }) => id === periodo);
  const agruparEfectivo = periodoActual?.agrupar || agrupacionAutomatica(diasDelRango(aplicados));

  const consulta = useCallback((extra = {}) => {
    const parametros = new URLSearchParams();
    Object.entries({ ...aplicados, ...extra }).forEach(([clave, valor]) => {
      if (valor !== '' && valor !== undefined && valor !== null) parametros.set(clave, valor);
    });
    return parametros.toString();
  }, [aplicados]);

  // `manual`: lo pidió el botón Actualizar. Entonces el ícono gira al menos
  // medio segundo y sale un aviso; antes la recarga tardaba una fracción de
  // segundo, nada cambiaba en pantalla si no hubo actividad nueva y parecía
  // que el botón no hacía nada.
  const cargar = useCallback(async ({ manual = false } = {}) => {
    // no-store: siempre datos frescos del servidor, nunca la copia del navegador.
    const opciones = { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' };
    const inicio = Date.now();
    setActualizando(true);
    setError('');
    try {
      const [datosResumen, datosEventos] = await Promise.all([
        apiJson(`/api/admin/auditoria/resumen?${consulta({ agrupar: agruparEfectivo })}`, opciones),
        apiJson(`/api/admin/auditoria/eventos?${consulta({ pagina, limite: 25 })}`, opciones),
      ]);
      if (manual) {
        const espera = 500 - (Date.now() - inicio);
        if (espera > 0) await new Promise((resolver) => setTimeout(resolver, espera));
      }
      setResumen(datosResumen);
      setListado(datosEventos);
      setActualizadoEn(new Date());
      if (manual) notificarExito('Datos de auditoría actualizados.', { titulo: 'Auditoría', duracion: 2500 });
    } catch (err) {
      setError(err.message || 'No se pudo cargar el registro de auditoría.');
    } finally {
      setCargando(false);
      setActualizando(false);
    }
  }, [token, consulta, pagina, agruparEfectivo, notificarExito]);

  useEffect(() => {
    cargar();
  }, [cargar]);

  const elegirPeriodo = (id) => {
    const { rango } = PERIODOS.find((p) => p.id === id);
    const fechas = rango(hoyEnLima());
    setPeriodo(id);
    setPagina(1);
    setFiltros((actuales) => ({ ...actuales, ...fechas }));
    setAplicados((actuales) => ({ ...actuales, ...fechas }));
  };

  const aplicarFiltros = (evento) => {
    evento.preventDefault();
    setPagina(1);
    // Si se cambiaron las fechas a mano, el rango ya no es el del periodo.
    const fechasPeriodo = periodoActual?.rango(hoyEnLima());
    if (!fechasPeriodo || fechasPeriodo.desde !== filtros.desde || fechasPeriodo.hasta !== filtros.hasta) {
      setPeriodo(filtros.desde || filtros.hasta ? 'personalizado' : 'todo');
    }
    setAplicados({ ...filtros });
  };

  const limpiarFiltros = () => {
    const vacio = { desde: '', hasta: '', tipo: '', valoracion: '', q: '' };
    setFiltros(vacio);
    setPagina(1);
    setPeriodo('todo');
    setAplicados(vacio);
  };

  // Reporte PDF o Excel con el mismo periodo, filtros y agrupación de la pantalla.
  const exportar = async (formato) => {
    setExportando(formato);
    setError('');
    try {
      const respuesta = await apiFetch(`/api/admin/auditoria/reporte/${formato}?${consulta({ agrupar: agruparEfectivo, periodo: PERIODOS.some(({ id }) => id === periodo) ? periodo : '' })}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!respuesta.ok) {
        const datos = await respuesta.json().catch(() => ({}));
        throw new Error(datos.error || 'No se pudo generar el reporte.');
      }
      const disposicion = respuesta.headers.get('Content-Disposition') || '';
      const extension = formato === 'pdf' ? 'pdf' : 'xlsx';
      const nombre = disposicion.match(/filename="?([^";]+)"?/i)?.[1]
        || `Reporte_Auditoria_${new Date().toISOString().slice(0, 10)}.${extension}`;
      const url = URL.createObjectURL(await respuesta.blob());
      const enlace = document.createElement('a');
      enlace.href = url;
      enlace.download = nombre;
      document.body.appendChild(enlace);
      enlace.click();
      enlace.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    } finally {
      setExportando('');
    }
  };

  if (cargando) return <OilLoader label="Cargando auditoría" inline />;

  // Promedio de consultas por unidad de la gráfica (hora, día, semana o mes).
  // Se cuenta desde el primer periodo con actividad: los periodos vacíos de
  // antes de que existiera el registro bajaban el promedio (21 consultas de
  // un solo mes daban 1,8 "por mes" al repartirlas en 12 meses).
  const serie = resumen?.serie || [];
  const primeraConActividad = serie.findIndex((fila) => fila.consultas + fila.descargas > 0);
  const periodosPromedio = primeraConActividad === -1 ? [] : serie.slice(primeraConActividad);
  const consultasPromedio = periodosPromedio.reduce((suma, fila) => suma + fila.consultas, 0);
  const promedioPorPeriodo = periodosPromedio.length
    ? Math.round((consultasPromedio / periodosPromedio.length) * 10) / 10
    : 0;
  const agruparResumen = resumen?.agrupar || agruparEfectivo;
  const unidadPromedio = { hora: 'hora', dia: 'día', semana: 'semana', mes: 'mes' }[agruparResumen];
  const unidadesPromedio = { hora: 'horas', dia: 'días', semana: 'semanas', mes: 'meses' }[agruparResumen];
  const femenino = agruparResumen === 'hora' || agruparResumen === 'semana';
  // Rango exacto en palabras, para la línea bajo los botones y las tarjetas.
  const rangoExacto = aplicados.desde && aplicados.hasta
    ? (aplicados.desde === aplicados.hasta ? fechaLegible(aplicados.desde) : `${fechaLegible(aplicados.desde)} al ${fechaLegible(aplicados.hasta)}`)
    : aplicados.desde ? `desde ${fechaLegible(aplicados.desde)}`
      : aplicados.hasta ? `hasta ${fechaLegible(aplicados.hasta)}` : 'todo el historial';
  const textoPeriodo = periodo === 'todo' && !aplicados.desde && !aplicados.hasta
    ? 'Todo el historial (desde que se activó el registro)'
    : `${periodoActual ? periodoActual.etiqueta : 'Rango elegido'}: ${rangoExacto}`;
  const tiempo = resumen?.tiempo || { consultas: 0, sumaMs: 0, promedioMs: resumen?.tiempoPromedioMs || 0, medianaMs: 0, minimoMs: 0, maximoMs: 0 };
  const totalConsultas = resumen?.totalConsultas ?? 0;
  const totalDescargas = resumen?.totalDescargas ?? 0;
  const porResultado = resumen?.porResultado || [];
  const etiquetaClave = (clave) => {
    if (!clave) return '';
    const [anio, mes, dia] = clave.slice(0, 10).split('-');
    if (agruparResumen === 'hora') return `${clave.slice(11, 13)}:00`;
    if (agruparResumen === 'mes') return `${mes}/${anio}`;
    return `${dia}/${mes}${agruparResumen === 'semana' ? ' (semana)' : ''}`;
  };
  const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

  // Cada explicación es una lista: qué mide, la fórmula, la fórmula con los
  // valores reales reemplazados y el resultado. Se muestra al pasar el cursor.
  const explicaciones = {
    Consultas: {
      filas: [
        ['Periodo', textoPeriodo],
        ['Fórmula', 'Suma de las preguntas al asistente, por resultado'],
        ['Aplicada', porResultado.length
          ? `${porResultado.map((fila) => `${fila.total} ${(RESULTADOS[fila.resultado] || fila.resultado).toLowerCase()}`).join(' + ')} = ${totalConsultas}`
          : `${totalConsultas}`],
        ['Resultado', plural(totalConsultas, 'consulta', 'consultas')],
      ],
      nota: 'Incluye saludos y preguntas fuera de alcance de todo el personal.',
    },
    Descargas: {
      filas: [
        ['Periodo', textoPeriodo],
        ['Fórmula', 'Suma de descargas de software, manuales y archivos'],
        ['Resultado', plural(totalDescargas, 'descarga', 'descargas')],
      ],
      nota: 'Suma las descargas de todo el personal.',
    },
    Promedio: periodosPromedio.length
      ? {
        filas: [
          ['Periodo', textoPeriodo],
          ['Fórmula', `Consultas ÷ ${unidadesPromedio} contadas`],
          ['Aplicada', `${consultasPromedio} ÷ ${periodosPromedio.length} = ${promedioPorPeriodo}`],
          [`${unidadesPromedio.charAt(0).toUpperCase()}${unidadesPromedio.slice(1)} contadas`, periodosPromedio.length === 1
            ? etiquetaClave(periodosPromedio[0].periodo)
            : `de ${etiquetaClave(periodosPromedio[0].periodo)} a ${etiquetaClave(periodosPromedio[periodosPromedio.length - 1].periodo)} (${periodosPromedio.length})`],
          ['Resultado', `${promedioPorPeriodo} consultas por ${unidadPromedio}`],
        ],
        nota: `Se cuenta desde ${femenino ? 'la primera' : 'el primer'} ${unidadPromedio} con actividad; ${femenino ? 'las' : 'los'} ${unidadesPromedio} sin consultas en medio cuentan como 0.`,
      }
      : { filas: [['Periodo', textoPeriodo]], nota: 'Aún no hay consultas en este periodo.' },
    Tiempo: tiempo.consultas
      ? {
        filas: [
          ['Periodo', textoPeriodo],
          ['Fórmula', 'Suma de los tiempos de respuesta ÷ respuestas del periodo'],
          ['Aplicada', `${segundos(tiempo.sumaMs)} ÷ ${tiempo.consultas} = ${segundos(tiempo.promedioMs)}`],
          ['Respuestas contadas', `${tiempo.consultas} de ${plural(totalConsultas, 'consulta', 'consultas')} del periodo`],
          ['Resultado', `${segundos(tiempo.promedioMs)} de promedio`],
          ['Mediana', `${segundos(tiempo.medianaMs)} (la mitad tardó menos)`],
          ['Más rápida / lenta', `${segundos(tiempo.minimoMs)} / ${segundos(tiempo.maximoMs)}`],
        ],
        nota: 'Solo cuenta las respuestas reales del periodo elegido (con o sin fuentes). Los saludos, las preguntas fuera de alcance y los errores se responden al instante y no se cuentan, por eso el número puede ser menor que el total de Consultas. Unas pocas respuestas lentas suben mucho el promedio; la mediana muestra el tiempo típico.',
      }
      : { filas: [['Periodo', textoPeriodo]], nota: 'Aún no hay respuestas en este periodo.' },
  };
  const sinActividad = (resumen?.totalConsultas ?? 0) + (resumen?.totalDescargas ?? 0) === 0;
  const hayFiltros = Object.values(aplicados).some((valor) => valor !== '');
  const valoraciones = resumen?.valoraciones || { likes: 0, dislikes: 0, motivos: [], fuentesDislike: [] };
  const totalVotos = valoraciones.likes + valoraciones.dislikes;
  const satisfaccion = totalVotos ? Math.round((valoraciones.likes / totalVotos) * 100) : 0;

  return (
    <section className="auditoria">
      <header className="auditoria__cabecera">
        <div>
          <h2>Auditoría</h2>
          <p>Uso general de la plataforma: consultas al asistente y descargas de software, manuales y archivos.</p>
          <p className="auditoria__privacidad"><FiLock aria-hidden="true" /> Registro anónimo: no se guardan las preguntas ni quién consultó o descargó.</p>
        </div>
        <div className="auditoria__acciones">
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={() => cargar({ manual: true })}
            disabled={actualizando}
            title={actualizadoEn ? `Última actualización: ${actualizadoEn.toLocaleTimeString('es-PE')}` : undefined}
          >
            <FiRefreshCw aria-hidden="true" className={actualizando ? 'auditoria__girando' : ''} />
            {actualizando ? 'Actualizando…' : 'Actualizar'}
          </button>
          <button
            type="button"
            className="auditoria__boton auditoria__boton--secundario"
            onClick={() => exportar('pdf')}
            disabled={Boolean(exportando) || sinActividad}
            title="Reporte con indicadores, gráficos y la actividad reciente"
          >
            <FaFilePdf aria-hidden="true" className="auditoria__icono-pdf" />
            {exportando === 'pdf' ? 'Generando…' : 'Reporte PDF'}
          </button>
          <button
            type="button"
            className="auditoria__boton auditoria__boton--secundario"
            onClick={() => exportar('excel')}
            disabled={Boolean(exportando) || sinActividad}
            title="Libro de Excel con el resumen, el uso en el tiempo y todo el detalle"
          >
            <PiMicrosoftExcelLogoFill aria-hidden="true" className="auditoria__icono-excel" />
            {exportando === 'excel' ? 'Generando…' : 'Excel'}
          </button>
        </div>
      </header>

      <div className="auditoria__periodos">
        <span className="auditoria__periodos-etiqueta">Periodo</span>
        <div className="auditoria__segmentos" role="group" aria-label="Periodo">
          {PERIODOS.map(({ id, etiqueta, ayuda }) => (
            <button
              type="button"
              key={id}
              className={periodo === id ? 'activo' : ''}
              aria-pressed={periodo === id}
              title={ayuda}
              onClick={() => elegirPeriodo(id)}
            >
              {etiqueta}
            </button>
          ))}
        </div>
        {/* Rango exacto que se está viendo y cómo se agrupa la gráfica. */}
        <small className="auditoria__periodos-ayuda">
          <strong>Mostrando:</strong> {periodo === 'todo' && !aplicados.desde && !aplicados.hasta ? 'todo el historial, desde que se activó el registro' : rangoExacto}
          {' · '}gráfica {NOMBRE_AGRUPACION[agruparEfectivo]}
          {periodoActual && periodo !== 'todo' ? ` · ${periodoActual.ayuda.split(',')[0]}` : ''}
        </small>
      </div>

      <form className="auditoria__filtros" onSubmit={aplicarFiltros}>
        <label>
          <span>Desde</span>
          <input type="date" value={filtros.desde} onChange={(e) => setFiltros({ ...filtros, desde: e.target.value })} />
        </label>
        <label>
          <span>Hasta</span>
          <input type="date" value={filtros.hasta} onChange={(e) => setFiltros({ ...filtros, hasta: e.target.value })} />
        </label>
        <label>
          <span>Tipo</span>
          <select value={filtros.tipo} onChange={(e) => setFiltros({ ...filtros, tipo: e.target.value })}>
            <option value="">Todos</option>
            <option value="consulta">Consultas</option>
            <option value="descarga">Descargas</option>
          </select>
        </label>
        <label>
          <span>Valoración</span>
          <select value={filtros.valoracion} onChange={(e) => setFiltros({ ...filtros, valoracion: e.target.value })}>
            <option value="">Todas</option>
            <option value="like">Útil</option>
            <option value="dislike">No útil</option>
            <option value="sin_valorar">Sin valorar</option>
          </select>
        </label>
        <label className="auditoria__buscar">
          <span>Buscar</span>
          <span className="auditoria__buscar-campo">
            <FiSearch aria-hidden="true" />
            <input
              type="search"
              placeholder="Archivo o fuente citada"
              value={filtros.q}
              onChange={(e) => setFiltros({ ...filtros, q: e.target.value })}
            />
          </span>
        </label>
        <div className="auditoria__filtros-botones">
          <button type="submit" className="auditoria__boton auditoria__boton--primario">Filtrar</button>
          <button type="button" className="auditoria__boton auditoria__boton--texto" onClick={limpiarFiltros}>Limpiar</button>
        </div>
      </form>

      {error && <p className="auditoria__error" role="alert">{error}</p>}

      {sinActividad && !hayFiltros && (
        <div className="auditoria__aviso">
          <FiActivity aria-hidden="true" />
          <div>
            <strong>Todavía no hay actividad registrada</strong>
            <p>
              Cada consulta al asistente y cada descarga se guarda en la base de datos y se conserva aunque se
              reinicie el servidor. Lo ocurrido antes de activar esta función no se registró, por eso aún no hay datos.
            </p>
          </div>
        </div>
      )}

      <div className="auditoria__tarjetas">
        {[
          { icono: FiMessageSquare, etiqueta: 'Consultas', valor: totalConsultas, ayuda: 'Preguntas al asistente', tono: 'rojo', explicacion: explicaciones.Consultas },
          { icono: FiDownloadCloud, etiqueta: 'Descargas', valor: resumen?.totalDescargas ?? 0, ayuda: 'Total de todo el personal', tono: 'azul', explicacion: explicaciones.Descargas },
          { icono: FiTrendingUp, etiqueta: `Promedio por ${unidadPromedio}`, valor: promedioPorPeriodo, ayuda: `Consultas por ${unidadPromedio}`, tono: 'neutro', explicacion: explicaciones.Promedio },
          {
            icono: FiClock,
            etiqueta: 'Tiempo de respuesta',
            valor: segundos(tiempo.promedioMs),
            ayuda: tiempo.consultas ? `Promedio de ${plural(tiempo.consultas, 'respuesta', 'respuestas')} · mediana ${segundos(tiempo.medianaMs)}` : 'Promedio por respuesta',
            tono: 'ambar',
            explicacion: explicaciones.Tiempo,
          },
        ].map(({ icono: Icono, etiqueta, valor, ayuda, tono, explicacion }) => (
          <div className="auditoria__tarjeta" key={etiqueta} tabIndex={0} aria-describedby={`explicacion-${tono}`}>
            <span className={`auditoria__tarjeta-icono auditoria__tarjeta-icono--${tono}`}><Icono aria-hidden="true" /></span>
            <span className="auditoria__tarjeta-info" aria-hidden="true"><FiInfo /></span>
            <span className="auditoria__tarjeta-explicacion" role="tooltip" id={`explicacion-${tono}`}>
              <strong className="auditoria__explicacion-titulo">¿Cómo se calcula?</strong>
              <span className="auditoria__explicacion-lista">
                {explicacion.filas.map(([clave, valor]) => (
                  <span className={`auditoria__explicacion-fila${clave === 'Aplicada' ? ' auditoria__explicacion-fila--formula' : ''}`} key={clave}>
                    <span>{clave}</span>
                    <span>{valor}</span>
                  </span>
                ))}
              </span>
              {explicacion.nota && <small className="auditoria__explicacion-nota">{explicacion.nota}</small>}
            </span>
            <div>
              <span className="auditoria__tarjeta-etiqueta">{etiqueta}</span>
              <strong>{valor}</strong>
              <small>{ayuda}</small>
            </div>
          </div>
        ))}
      </div>

      <CalidadAsistente token={token} />

      <div className="auditoria__panel">
        <div className="auditoria__panel-cabecera">
          <h3>Uso en el tiempo</h3>
          <small className="auditoria__tenue">{periodoActual ? periodoActual.ayuda : `Rango personalizado, por ${({ hora: 'hora', dia: 'día', semana: 'semana', mes: 'mes' })[agruparEfectivo]}`}</small>
        </div>
        <GraficaUsoAuditoria serie={resumen?.serie || []} agrupar={resumen?.agrupar || agruparEfectivo} />
      </div>

      <div className="auditoria__paneles">
        <div className="auditoria__panel">
          <h3 className="auditoria__titulo-icono auditoria__titulo-icono--util"><FiThumbsUp aria-hidden="true" /> Calidad de las respuestas</h3>
          {totalVotos === 0 ? (
            <p className="auditoria__vacio">Aún no hay valoraciones. Aparecen cuando el personal marca una respuesta del asistente como útil o no útil.</p>
          ) : (
            <div className="auditoria__satisfaccion">
              <div className="auditoria__satisfaccion-cifra">
                <strong>{satisfaccion}%</strong>
                <span>de respuestas útiles</span>
              </div>
              <div
                className="auditoria__satisfaccion-barra"
                role="img"
                aria-label={`${valoraciones.likes} útiles y ${valoraciones.dislikes} no útiles`}
              >
                <span className="auditoria__satisfaccion-like" style={{ width: `${satisfaccion}%` }} />
                <span className="auditoria__satisfaccion-dislike" style={{ width: `${100 - satisfaccion}%` }} />
              </div>
              <ul className="auditoria__satisfaccion-detalle">
                <li><FiThumbsUp aria-hidden="true" /> Útiles <strong>{valoraciones.likes}</strong></li>
                <li><FiThumbsDown aria-hidden="true" /> No útiles <strong>{valoraciones.dislikes}</strong></li>
              </ul>
              <small>{totalVotos} de {resumen?.totalConsultas ?? 0} consultas valoradas</small>
            </div>
          )}
        </div>

        <div className="auditoria__panel">
          <h3 className="auditoria__titulo-icono auditoria__titulo-icono--no-util"><FiThumbsDown aria-hidden="true" /> Motivos de respuestas no útiles</h3>
          {(valoraciones.motivos || []).length === 0 ? (
            <p className="auditoria__vacio">Ninguna respuesta marcada como no útil.</p>
          ) : (
            <ul className="auditoria__ranking auditoria__ranking--dislike">
              {valoraciones.motivos.map((fila) => (
                <li key={fila.motivo}>
                  <span>{MOTIVOS[fila.motivo] || fila.motivo}</span>
                  <strong>{fila.total}</strong>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="auditoria__panel">
          <h3 className="auditoria__titulo-icono auditoria__titulo-icono--no-util"><FiThumbsDown aria-hidden="true" /> Fuentes en respuestas no útiles</h3>
          {(valoraciones.fuentesDislike || []).length === 0 ? (
            <p className="auditoria__vacio">Sin fuentes en respuestas no útiles.</p>
          ) : (
            <>
              <ul className="auditoria__ranking auditoria__ranking--dislike">
                {valoraciones.fuentesDislike.map((fila) => (
                  <li key={fila.fuente}>
                    <span>{fila.fuente}</span>
                    <strong>{fila.total}</strong>
                  </li>
                ))}
              </ul>
              <p className="auditoria__nota">Conviene revisar estos manuales o su indexación.</p>
            </>
          )}
        </div>
      </div>

      <div className="auditoria__paneles">
        <div className="auditoria__panel">
          <h3>Resultado de las consultas</h3>
          {(resumen?.porResultado || []).length === 0 ? (
            <p className="auditoria__vacio">Sin consultas registradas.</p>
          ) : (
            <ul className="auditoria__ranking">
              {resumen.porResultado.map((fila) => (
                <li key={fila.resultado}>
                  <span><Resultado valor={fila.resultado} /></span>
                  <strong>{fila.total}</strong>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="auditoria__panel">
          <h3>Fuentes más citadas</h3>
          {(resumen?.fuentes || []).length === 0 ? (
            <p className="auditoria__vacio">El asistente aún no ha citado fuentes.</p>
          ) : (
            <ul className="auditoria__ranking auditoria__ranking--consultas">
              {resumen.fuentes.map((fila) => (
                <li key={fila.fuente}>
                  <span>{fila.fuente}</span>
                  <strong>{fila.total}</strong>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="auditoria__panel">
          <h3>Descargas más frecuentes</h3>
          {(resumen?.descargas || []).length === 0 ? (
            <p className="auditoria__vacio">Sin descargas registradas.</p>
          ) : (
            <ul className="auditoria__ranking auditoria__ranking--descargas">
              {resumen.descargas.map((fila) => (
                <li key={fila.archivo}>
                  <span>
                    {fila.archivo}
                    <small>{RECURSOS[fila.recurso] || fila.recurso}</small>
                  </span>
                  <strong>{fila.total}</strong>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="auditoria__panel auditoria__panel--tabla">
        <h3>Actividad reciente ({listado.total})</h3>
        {/* Con más de 10 eventos la tabla deja de crecer y se desplaza por
            dentro, con el encabezado fijo. */}
        <div className={`auditoria__tabla-wrap${listado.eventos.length > 10 ? ' auditoria__tabla-wrap--scroll' : ''}`}>
          <table className="auditoria__tabla">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Tipo</th>
                <th>Fuentes citadas / Archivo</th>
                <th>Resultado</th>
                <th>Duración</th>
                <th>Valoración</th>
              </tr>
            </thead>
            <tbody>
              {listado.eventos.length === 0 ? (
                <tr>
                  <td colSpan={6} className="auditoria__vacio">No hay eventos con estos filtros.</td>
                </tr>
              ) : listado.eventos.map((evento) => (
                <tr key={evento.id}>
                  <td className="auditoria__fecha">{formatoFecha.format(new Date(evento.fecha))}</td>
                  <td>
                    <span className={`auditoria__etiqueta auditoria__etiqueta--${evento.tipo}`}>
                      {evento.tipo === 'consulta' ? 'Consulta' : 'Descarga'}
                    </span>
                  </td>
                  <td className="auditoria__detalle">
                    {evento.tipo === 'consulta'
                      ? (evento.fuentes?.length ? evento.fuentes.join(', ') : <span className="auditoria__tenue">Sin fuentes citadas</span>)
                      : (evento.archivo || evento.recursoId)}
                  </td>
                  <td>
                    {evento.tipo === 'consulta'
                      ? <Resultado valor={evento.resultado} />
                      : (RECURSOS[evento.recurso] || evento.recurso)}
                  </td>
                  <td>{segundos(evento.duracionMs)}</td>
                  <td>{evento.tipo === 'consulta' ? <Valoracion valoracion={evento.valoracion} /> : <span className="auditoria__tenue">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {listado.paginas > 1 && (
          <div className="auditoria__paginacion">
            <button type="button" className="auditoria__boton auditoria__boton--secundario" disabled={pagina <= 1} onClick={() => setPagina((p) => p - 1)}>Anterior</button>
            <span>Página {pagina} de {listado.paginas}</span>
            <button type="button" className="auditoria__boton auditoria__boton--secundario" disabled={pagina >= listado.paginas} onClick={() => setPagina((p) => p + 1)}>Siguiente</button>
          </div>
        )}
      </div>
    </section>
  );
}

// Auditoría tiene dos pestañas: el uso de la plataforma y el buzón anónimo de
// sugerencias. La pestaña de sugerencias muestra cuántas hay sin revisar.
export default function GestionAuditoria({ token }) {
  const [pestana, setPestana] = useState('uso');
  const [nuevas, setNuevas] = useState(0);

  useEffect(() => {
    apiJson('/api/admin/sugerencias?estado=nueva', { headers: { Authorization: `Bearer ${token}` } })
      .then((respuesta) => setNuevas(respuesta.porEstado?.nueva || 0))
      .catch(() => {});
  }, [token]);

  const pestanas = [
    { id: 'uso', etiqueta: 'Uso y calidad', icono: FiActivity },
    { id: 'sugerencias', etiqueta: 'Sugerencias', icono: FiMessageSquare, contador: nuevas },
  ];

  return (
    <div className="auditoria-contenedor">
      <div className="auditoria__pestanas" role="tablist" aria-label="Secciones de auditoría">
        {pestanas.map(({ id, etiqueta, icono: Icono, contador }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`auditoria-pestana-${id}`}
            aria-selected={pestana === id}
            aria-controls={`auditoria-panel-${id}`}
            className={`auditoria__pestana${pestana === id ? ' is-activa' : ''}`}
            onClick={() => setPestana(id)}
          >
            <Icono aria-hidden="true" /> {etiqueta}
            {contador > 0 && <span className="auditoria__pestana-contador" title={`${contador} sin revisar`}>{contador > 99 ? '99+' : contador}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`auditoria-panel-${pestana}`} aria-labelledby={`auditoria-pestana-${pestana}`}>
        {pestana === 'uso'
          ? <UsoAuditoria token={token} />
          : <SugerenciasAuditoria token={token} onConteoNuevas={setNuevas} />}
      </div>
    </div>
  );
}
