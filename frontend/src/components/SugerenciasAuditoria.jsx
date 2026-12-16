import { useCallback, useEffect, useState } from 'react';
import { FiChevronLeft, FiChevronRight, FiImage, FiLock, FiRefreshCw, FiTrash2, FiX } from 'react-icons/fi';
import { apiFetch, apiJson } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import { CATEGORIAS_SUGERENCIA } from './BuzonSugerencias';
import OilLoader from './common/OilLoader';

// Auditoría → Sugerencias: el Administrador lee las sugerencias anónimas, les
// cambia el estado y abre las imágenes adjuntas.

const ESTADOS = [
  { id: 'nueva', etiqueta: 'Nueva', plural: 'Nuevas' },
  { id: 'en_revision', etiqueta: 'En revisión', plural: 'En revisión' },
  { id: 'implementada', etiqueta: 'Implementada', plural: 'Implementadas' },
  { id: 'descartada', etiqueta: 'Descartada', plural: 'Descartadas' },
];
const ETIQUETA_CATEGORIA = Object.fromEntries(CATEGORIAS_SUGERENCIA.map((c) => [c.id, c.etiqueta]));
const LARGO_RESUMEN = 360;

const formatoFecha = new Intl.DateTimeFormat('es-PE', {
  day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'America/Lima',
});

// Las imágenes necesitan el token, así que se piden con fetch y se muestran
// como blob local.
function useImagenProtegida(token, id) {
  const [url, setUrl] = useState('');
  const [fallo, setFallo] = useState(false);
  useEffect(() => {
    let vigente = true;
    let creada = '';
    apiFetch(`/api/admin/sugerencias/imagenes/${id}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => { if (!res.ok) throw new Error(); return res.blob(); })
      .then((blob) => {
        if (!vigente) return;
        creada = URL.createObjectURL(blob);
        setUrl(creada);
      })
      .catch(() => { if (vigente) setFallo(true); });
    return () => { vigente = false; if (creada) URL.revokeObjectURL(creada); };
  }, [token, id]);
  return { url, fallo };
}

function Miniatura({ token, id, indice, onAbrir }) {
  const { url, fallo } = useImagenProtegida(token, id);
  return (
    <button type="button" className="sugerencias__miniatura" onClick={() => url && onAbrir(url)} disabled={!url} aria-label={`Ver imagen ${indice + 1}`}>
      {url ? <img src={url} alt="" /> : <FiImage aria-hidden="true" className={fallo ? '' : 'sugerencias__cargando-imagen'} />}
    </button>
  );
}

function Sugerencia({ token, sugerencia, onCambiarEstado, onEliminar, onAbrirImagen, ocupada }) {
  const [expandida, setExpandida] = useState(false);
  const larga = sugerencia.descripcion.length > LARGO_RESUMEN;
  const texto = larga && !expandida ? `${sugerencia.descripcion.slice(0, LARGO_RESUMEN).trimEnd()}…` : sugerencia.descripcion;

  return (
    <article className={`sugerencias__item sugerencias__item--${sugerencia.estado}`}>
      <div className="sugerencias__meta">
        <span className="sugerencias__categoria">
          {ETIQUETA_CATEGORIA[sugerencia.categoria] || sugerencia.categoria}
          {sugerencia.tema ? ` · ${sugerencia.tema}` : ''}
        </span>
        <time dateTime={sugerencia.fecha}>{formatoFecha.format(new Date(sugerencia.fecha))}</time>
        <div className="sugerencias__controles">
          <select
              value={sugerencia.estado}
              onChange={(evento) => onCambiarEstado(sugerencia.id, evento.target.value)}
              disabled={ocupada}
              aria-label="Estado de la sugerencia"
              className={`sugerencias__estado-select sugerencias__estado-select--${sugerencia.estado}`}
            >
              {ESTADOS.map((estado) => <option key={estado.id} value={estado.id}>{estado.etiqueta}</option>)}
            </select>
          <button type="button" className="sugerencias__eliminar" onClick={() => onEliminar(sugerencia)} disabled={ocupada} title="Eliminar sugerencia" aria-label="Eliminar sugerencia">
            <FiTrash2 aria-hidden="true" />
          </button>
        </div>
      </div>
      <h3>{sugerencia.titulo}</h3>
      <p className="sugerencias__descripcion">{texto}</p>
      {larga && (
        <button type="button" className="sugerencias__ver-mas" onClick={() => setExpandida((valor) => !valor)}>
          {expandida ? 'Ver menos' : 'Ver completa'}
        </button>
      )}
      {sugerencia.imagenes.length > 0 && (
        <div className="sugerencias__imagenes">
          {sugerencia.imagenes.map((id, indice) => (
            <Miniatura key={id} token={token} id={id} indice={indice} onAbrir={onAbrirImagen} />
          ))}
        </div>
      )}
    </article>
  );
}

export default function SugerenciasAuditoria({ token, onConteoNuevas }) {
  const { notificarExito, notificarError } = useNotification();
  const [estado, setEstado] = useState('');
  const [categoria, setCategoria] = useState('');
  const [pagina, setPagina] = useState(1);
  const [datos, setDatos] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState('');
  const [ocupada, setOcupada] = useState('');
  const [imagenAbierta, setImagenAbierta] = useState('');

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      const parametros = new URLSearchParams({ pagina: String(pagina) });
      if (estado) parametros.set('estado', estado);
      if (categoria) parametros.set('categoria', categoria);
      const respuesta = await apiJson(`/api/admin/sugerencias?${parametros}`, { headers: { Authorization: `Bearer ${token}` } });
      setDatos(respuesta);
      setError('');
      if (!categoria) onConteoNuevas?.(respuesta.porEstado?.nueva || 0);
    } catch (err) {
      setError(err.message || 'No se pudieron cargar las sugerencias.');
    } finally {
      setCargando(false);
    }
  }, [token, estado, categoria, pagina, onConteoNuevas]);

  useEffect(() => { cargar(); }, [cargar]);

  useEffect(() => {
    if (!imagenAbierta) return undefined;
    const alPresionar = (evento) => { if (evento.key === 'Escape') setImagenAbierta(''); };
    document.addEventListener('keydown', alPresionar);
    return () => document.removeEventListener('keydown', alPresionar);
  }, [imagenAbierta]);

  const cambiarEstado = async (id, nuevo) => {
    setOcupada(id);
    try {
      await apiJson(`/api/admin/sugerencias/${id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ estado: nuevo }),
      });
      await cargar();
    } catch (err) {
      notificarError(err.message || 'No se pudo actualizar la sugerencia.');
    } finally {
      setOcupada('');
    }
  };

  const eliminar = async (sugerencia) => {
    if (!window.confirm(`¿Eliminar la sugerencia "${sugerencia.titulo}" y sus imágenes? Esta acción no se puede deshacer.`)) return;
    setOcupada(sugerencia.id);
    try {
      await apiJson(`/api/admin/sugerencias/${sugerencia.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
      notificarExito('Sugerencia eliminada.');
      if (datos?.items.length === 1 && pagina > 1) setPagina(pagina - 1);
      else await cargar();
    } catch (err) {
      notificarError(err.message || 'No se pudo eliminar la sugerencia.');
    } finally {
      setOcupada('');
    }
  };

  const porEstado = datos?.porEstado || {};
  const totalTodas = Object.values(porEstado).reduce((suma, valor) => suma + valor, 0);
  const filtroEstado = (id) => { setEstado(id); setPagina(1); };

  return (
    <div className="sugerencias">
      <header className="auditoria__cabecera">
        <div>
          <h2>Sugerencias</h2>
          <p>Ideas de mejora que envía el personal desde "Sugerir una mejora" en la barra lateral.</p>
          <p className="auditoria__privacidad"><FiLock aria-hidden="true" /> Anónimas: no se guarda quién envió cada sugerencia.</p>
        </div>
        <div className="auditoria__acciones">
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={cargar} disabled={cargando}>
            <FiRefreshCw aria-hidden="true" className={cargando ? 'auditoria__girando' : ''} /> Actualizar
          </button>
        </div>
      </header>

      <div className="sugerencias__filtros">
        <div className="sugerencias__chips" role="group" aria-label="Filtrar por estado">
          <button type="button" className={`sugerencias__chip${estado === '' ? ' is-activo' : ''}`} onClick={() => filtroEstado('')} aria-pressed={estado === ''}>
            Todas <span>{totalTodas}</span>
          </button>
          {ESTADOS.map(({ id, plural }) => (
            <button type="button" key={id} className={`sugerencias__chip${estado === id ? ' is-activo' : ''}`} onClick={() => filtroEstado(id)} aria-pressed={estado === id}>
              {plural} <span>{porEstado[id] || 0}</span>
            </button>
          ))}
        </div>
        <label className="sugerencias__categoria-filtro">
          <span>Categoría</span>
          <select value={categoria} onChange={(evento) => { setCategoria(evento.target.value); setPagina(1); }}>
            <option value="">Todas</option>
            {CATEGORIAS_SUGERENCIA.map(({ id, etiqueta }) => <option key={id} value={id}>{etiqueta}</option>)}
          </select>
        </label>
      </div>

      {error && <div className="auditoria__aviso"><p>{error}</p></div>}

      {cargando && !datos ? (
        <OilLoader label="Cargando sugerencias" inline />
      ) : datos && datos.items.length === 0 ? (
        <div className="sugerencias__vacio">
          {totalTodas === 0
            ? 'Aún no hay sugerencias. Aparecerán aquí cuando el personal las envíe.'
            : 'No hay sugerencias con estos filtros.'}
        </div>
      ) : datos && (
        <div className="sugerencias__lista">
          {datos.items.map((sugerencia) => (
            <Sugerencia
              key={sugerencia.id}
              token={token}
              sugerencia={sugerencia}
              ocupada={ocupada === sugerencia.id}
              onCambiarEstado={cambiarEstado}
              onEliminar={eliminar}
              onAbrirImagen={setImagenAbierta}
            />
          ))}
        </div>
      )}

      {datos && datos.paginas > 1 && (
        <div className="auditoria__paginacion">
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={() => setPagina(pagina - 1)} disabled={pagina <= 1 || cargando} aria-label="Página anterior">
            <FiChevronLeft aria-hidden="true" />
          </button>
          <span>Página {datos.pagina} de {datos.paginas}</span>
          <button type="button" className="auditoria__boton auditoria__boton--suave" onClick={() => setPagina(pagina + 1)} disabled={pagina >= datos.paginas || cargando} aria-label="Página siguiente">
            <FiChevronRight aria-hidden="true" />
          </button>
        </div>
      )}

      {imagenAbierta && (
        <div className="sugerencias__visor" role="dialog" aria-modal="true" aria-label="Imagen adjunta" onClick={() => setImagenAbierta('')}>
          <button type="button" className="sugerencias__visor-cerrar" onClick={() => setImagenAbierta('')} aria-label="Cerrar imagen"><FiX aria-hidden="true" /></button>
          <img src={imagenAbierta} alt="Imagen adjunta a la sugerencia" onClick={(evento) => evento.stopPropagation()} />
        </div>
      )}
    </div>
  );
}
