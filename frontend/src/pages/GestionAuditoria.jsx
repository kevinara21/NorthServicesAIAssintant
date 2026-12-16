import { useCallback, useEffect, useState } from 'react';
import { FaFilePdf } from 'react-icons/fa';
import { PiMicrosoftExcelLogoFill } from 'react-icons/pi';
import { FiActivity, FiClock, FiLock, FiDownloadCloud, FiMessageSquare, FiRefreshCw, FiSearch, FiThumbsDown, FiThumbsUp, FiTrendingUp } from 'react-icons/fi';
import { apiFetch, apiJson } from '../services/api';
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

function UsoAuditoria({ token }) {
  const [filtros, setFiltros] = useState({ desde: '', hasta: '', tipo: '', valoracion: '', q: '' });
  const [aplicados, setAplicados] = useState({ desde: '', hasta: '', tipo: '', valoracion: '', q: '' });
  const [pagina, setPagina] = useState(1);
  const [agrupacion, setAgrupacion] = useState('auto');
  const [resumen, setResumen] = useState(null);
  const [listado, setListado] = useState({ eventos: [], total: 0, paginas: 1 });
  const [cargando, setCargando] = useState(true);
  const [actualizando, setActualizando] = useState(false);
  const [exportando, setExportando] = useState('');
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
    const vacio = { desde: '', hasta: '', tipo: '', valoracion: '', q: '' };
    setFiltros(vacio);
    setPagina(1);
    setAgrupacion('auto');
    setAplicados(vacio);
  };

  // Reporte PDF o Excel con los mismos filtros y agrupación de la pantalla.
  const exportar = async (formato) => {
    setExportando(formato);
    setError('');
    try {
      const respuesta = await apiFetch(`/api/admin/auditoria/reporte/${formato}?${consulta({ agrupar: agruparEfectivo })}`, {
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

  const meses = resumen?.porMes || [];
  const promedioMensual = meses.length
    ? Math.round(meses.reduce((suma, fila) => suma + fila.consultas, 0) / meses.length)
    : 0;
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
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={cargar} disabled={actualizando}>
            <FiRefreshCw aria-hidden="true" className={actualizando ? 'auditoria__girando' : ''} />
            Actualizar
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

      <CalidadAsistente token={token} />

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
        <div className="auditoria__tabla-wrap">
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
