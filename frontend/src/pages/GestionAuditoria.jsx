import { useCallback, useEffect, useState } from 'react';
import { FiActivity, FiClock, FiLock, FiDownload, FiDownloadCloud, FiMessageSquare, FiRefreshCw, FiSearch, FiTrendingUp } from 'react-icons/fi';
import { apiFetch, apiJson } from '../services/api';
import OilLoader from '../components/common/OilLoader';
import GraficaUsoAuditoria from '../components/GraficaUsoAuditoria';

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

const RECURSOS = {
  software: 'Software',
  manual: 'Manual',
  archivo: 'Archivo',
};

const AGRUPACIONES = [
  { id: 'hora', etiqueta: 'Hora' },
  { id: 'dia', etiqueta: 'Día' },
  { id: 'semana', etiqueta: 'Semana' },
  { id: 'mes', etiqueta: 'Mes' },
];

const hoyEnLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });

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

export default function GestionAuditoria({ token }) {
  const [filtros, setFiltros] = useState({ desde: '', hasta: '', tipo: '', q: '' });
  const [aplicados, setAplicados] = useState({ desde: '', hasta: '', tipo: '', q: '' });
  const [pagina, setPagina] = useState(1);
  const [agrupacion, setAgrupacion] = useState('auto');
  const [resumen, setResumen] = useState(null);
  const [listado, setListado] = useState({ eventos: [], total: 0, paginas: 1 });
  const [cargando, setCargando] = useState(true);
  const [actualizando, setActualizando] = useState(false);
  const [exportando, setExportando] = useState(false);
  const [error, setError] = useState('');

  const diasRango = diasDelRango(aplicados);
  const horaDisponible = diasRango !== null && diasRango > 0 && diasRango <= 7;
  const elegida = agrupacion === 'hora' && !horaDisponible ? 'auto' : agrupacion;
  const agruparEfectivo = elegida === 'auto' ? agrupacionAutomatica(diasRango) : elegida;

  const consulta = useCallback((extra = {}) => {
    const parametros = new URLSearchParams();
    Object.entries({ ...aplicados, ...extra }).forEach(([clave, valor]) => {
      if (valor !== '' && valor !== undefined && valor !== null) parametros.set(clave, valor);
    });
    return parametros.toString();
  }, [aplicados]);

  const cargar = useCallback(async () => {
    const cabeceras = { headers: { Authorization: `Bearer ${token}` } };
    setActualizando(true);
    setError('');
    try {
      const [datosResumen, datosEventos] = await Promise.all([
        apiJson(`/api/admin/auditoria/resumen?${consulta({ agrupar: agruparEfectivo })}`, cabeceras),
        apiJson(`/api/admin/auditoria/eventos?${consulta({ pagina, limite: 25 })}`, cabeceras),
      ]);
      setResumen(datosResumen);
      setListado(datosEventos);
    } catch (err) {
      setError(err.message || 'No se pudo cargar el registro de auditoría.');
    } finally {
      setCargando(false);
      setActualizando(false);
    }
  }, [token, consulta, pagina, agruparEfectivo]);

  useEffect(() => {
    cargar();
  }, [cargar]);

  const aplicarFiltros = (evento) => {
    evento.preventDefault();
    setPagina(1);
    setAgrupacion('auto');
    setAplicados({ ...filtros });
  };

  const limpiarFiltros = () => {
    const vacio = { desde: '', hasta: '', tipo: '', q: '' };
    setFiltros(vacio);
    setPagina(1);
    setAgrupacion('auto');
    setAplicados(vacio);
  };

  const exportar = async () => {
    setExportando(true);
    try {
      const respuesta = await apiFetch(`/api/admin/auditoria/exportar?${consulta()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!respuesta.ok) throw new Error('No se pudo exportar el registro.');
      const blob = await respuesta.blob();
      const url = URL.createObjectURL(blob);
      const enlace = document.createElement('a');
      enlace.href = url;
      enlace.download = `auditoria_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(enlace);
      enlace.click();
      enlace.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    } finally {
      setExportando(false);
    }
  };

  if (cargando) return <OilLoader label="Cargando auditoría" inline />;

  const meses = resumen?.porMes || [];
  const promedioMensual = meses.length
    ? Math.round(meses.reduce((suma, fila) => suma + fila.consultas, 0) / meses.length)
    : 0;
  const sinActividad = (resumen?.totalConsultas ?? 0) + (resumen?.totalDescargas ?? 0) === 0;
  const hayFiltros = Object.values(aplicados).some((valor) => valor !== '');

  return (
    <section className="auditoria">
      <header className="auditoria__cabecera">
        <div>
          <h2>Auditoría</h2>
          <p>Uso general de la plataforma: consultas al asistente y descargas de software, manuales y archivos.</p>
          <p className="auditoria__privacidad"><FiLock aria-hidden="true" /> Registro anónimo: no se guardan las preguntas ni quién consultó o descargó.</p>
        </div>
        <div className="auditoria__acciones">
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={cargar} disabled={actualizando}>
            <FiRefreshCw aria-hidden="true" className={actualizando ? 'auditoria__girando' : ''} />
            Actualizar
          </button>
          <button type="button" className="auditoria__boton auditoria__boton--secundario" onClick={exportar} disabled={exportando || sinActividad}>
            <FiDownload aria-hidden="true" />
            {exportando ? 'Exportando…' : 'Exportar CSV'}
          </button>
        </div>
      </header>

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
          { icono: FiMessageSquare, etiqueta: 'Consultas', valor: resumen?.totalConsultas ?? 0, ayuda: 'Preguntas al asistente', tono: 'rojo' },
          { icono: FiDownloadCloud, etiqueta: 'Descargas', valor: resumen?.totalDescargas ?? 0, ayuda: 'Total de todo el personal', tono: 'azul' },
          { icono: FiTrendingUp, etiqueta: 'Promedio mensual', valor: promedioMensual, ayuda: 'Consultas por mes', tono: 'neutro' },
          { icono: FiClock, etiqueta: 'Tiempo de respuesta', valor: segundos(resumen?.tiempoPromedioMs), ayuda: 'Promedio por consulta', tono: 'ambar' },
        ].map(({ icono: Icono, etiqueta, valor, ayuda, tono }) => (
          <div className="auditoria__tarjeta" key={etiqueta}>
            <span className={`auditoria__tarjeta-icono auditoria__tarjeta-icono--${tono}`}><Icono aria-hidden="true" /></span>
            <div>
              <span className="auditoria__tarjeta-etiqueta">{etiqueta}</span>
              <strong>{valor}</strong>
              <small>{ayuda}</small>
            </div>
          </div>
        ))}
      </div>

      <div className="auditoria__panel">
        <div className="auditoria__panel-cabecera">
          <h3>Uso en el tiempo</h3>
          <div className="auditoria__segmentos" role="group" aria-label="Agrupar por">
            {AGRUPACIONES.map(({ id, etiqueta }) => {
              const deshabilitado = id === 'hora' && !horaDisponible;
              return (
                <button
                  type="button"
                  key={id}
                  className={agruparEfectivo === id ? 'activo' : ''}
                  aria-pressed={agruparEfectivo === id}
                  disabled={deshabilitado}
                  title={deshabilitado ? 'Elige un rango de hasta 7 días (Desde y Hasta) para ver por hora' : undefined}
                  onClick={() => setAgrupacion(id)}
                >
                  {etiqueta}
                </button>
              );
            })}
          </div>
        </div>
        <GraficaUsoAuditoria serie={resumen?.serie || []} agrupar={resumen?.agrupar || agruparEfectivo} />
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
                  <span>{RESULTADOS[fila.resultado] || fila.resultado}</span>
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
            <ul className="auditoria__ranking">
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
            <ul className="auditoria__ranking">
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
        <div className="auditoria__tabla-wrap">
          <table className="auditoria__tabla">
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Tipo</th>
                <th>Fuentes citadas / Archivo</th>
                <th>Resultado</th>
                <th>Duración</th>
              </tr>
            </thead>
            <tbody>
              {listado.eventos.length === 0 ? (
                <tr>
                  <td colSpan={5} className="auditoria__vacio">No hay eventos con estos filtros.</td>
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
                      ? (RESULTADOS[evento.resultado] || evento.resultado)
                      : (RECURSOS[evento.recurso] || evento.recurso)}
                  </td>
                  <td>{segundos(evento.duracionMs)}</td>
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
