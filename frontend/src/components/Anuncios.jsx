import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FiAlertTriangle, FiCalendar, FiCheck, FiClock, FiCpu, FiEdit3, FiImage, FiPlus, FiRefreshCw, FiTrash2, FiX } from 'react-icons/fi';
import { LuMegaphone } from 'react-icons/lu';
import { apiFetch, apiJson } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import '../styles/anuncios.css';

// Anuncios internos: todos los ven; quien tiene el permiso "Publicar
// anuncios" (o es Administrador) sube la imagen, deja que la IA proponga los
// campos, los revisa y publica.

const CATEGORIAS = [
  { id: 'qhse', etiqueta: 'QHSE' },
  { id: 'operaciones', etiqueta: 'Operaciones' },
  { id: 'rrhh', etiqueta: 'Recursos Humanos' },
  { id: 'capacitacion', etiqueta: 'Capacitación' },
  { id: 'evento', etiqueta: 'Evento' },
  { id: 'general', etiqueta: 'General' },
];
const nombreCategoria = (id) => CATEGORIAS.find((c) => c.id === id)?.etiqueta || 'General';
const MAX_BYTES = 5 * 1024 * 1024;
const FORMATOS = ['image/jpeg', 'image/png', 'image/webp'];

export const fechaCorta = (iso) => (iso
  ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  : '');

const CAMPOS_VACIOS = { titulo: '', resumen: '', categoria: 'general', prioridad: 'normal', fechaEvento: '', vigenteHasta: '' };

// La imagen se pide con el token (una etiqueta <img> no puede enviarlo) y se
// muestra como URL local.
export function ImagenAnuncio({ token, anuncio, className, alt }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let vigente = true;
    let creada = '';
    apiFetch(`/api/anuncios/${anuncio.id}/imagen?v=${anuncio.imagenVersion}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => {
        if (!vigente || !blob) return;
        creada = URL.createObjectURL(blob);
        setUrl(creada);
      })
      .catch(() => {});
    return () => {
      vigente = false;
      if (creada) URL.revokeObjectURL(creada);
    };
  }, [token, anuncio.id, anuncio.imagenVersion]);
  return url
    ? <img className={className} src={url} alt={alt} />
    : <div className={`${className} anuncios__imagen-cargando`} aria-hidden="true"><FiImage /></div>;
}

export function Etiquetas({ anuncio }) {
  return (
    <div className="anuncios__etiquetas">
      <span className={`anuncios__categoria anuncios__categoria--${anuncio.categoria}`}>{nombreCategoria(anuncio.categoria)}</span>
      {anuncio.prioridad === 'importante' && <span className="anuncios__importante"><FiAlertTriangle aria-hidden="true" /> Importante</span>}
      {anuncio.estado === 'pendiente' && <span className="anuncios__estado">En revisión</span>}
      {anuncio.estado === 'rechazado' && <span className="anuncios__estado anuncios__estado--rechazado">No aprobado</span>}
      {anuncio.estado !== 'pendiente' && anuncio.estado !== 'rechazado' && !anuncio.vigente && <span className="anuncios__vencido">Vencido</span>}
    </div>
  );
}

function Editor({ token, anuncio, puedePublicar, onCerrar, onGuardado }) {
  const { notificarError, notificarExito } = useNotification();
  const [campos, setCampos] = useState(() => (anuncio
    ? { ...CAMPOS_VACIOS, ...anuncio, fechaEvento: anuncio.fechaEvento || '', vigenteHasta: anuncio.vigenteHasta || '' }
    : CAMPOS_VACIOS));
  const [archivo, setArchivo] = useState(null);
  const [vista, setVista] = useState('');
  const [analizando, setAnalizando] = useState(false);
  const [analizado, setAnalizado] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [arrastrando, setArrastrando] = useState(false);
  const entradaRef = useRef(null);

  useEffect(() => () => { if (vista) URL.revokeObjectURL(vista); }, [vista]);
  useEffect(() => {
    const alPulsar = (e) => { if (e.key === 'Escape' && !guardando) onCerrar(); };
    document.addEventListener('keydown', alPulsar);
    return () => document.removeEventListener('keydown', alPulsar);
  }, [guardando, onCerrar]);

  const cambiar = (campo) => (e) => setCampos((actual) => ({ ...actual, [campo]: e.target.value }));

  const analizar = useCallback(async (imagen) => {
    setAnalizando(true);
    try {
      const datos = new FormData();
      datos.append('imagen', imagen);
      const respuesta = await apiJson('/api/anuncios/analizar', { token, method: 'POST', body: datos });
      setCampos((actual) => ({
        ...actual,
        ...Object.fromEntries(Object.entries(respuesta.campos || {}).map(([k, v]) => [k, v ?? ''])),
      }));
      setAnalizado(true);
    } catch (error) {
      notificarError(error.message, { titulo: 'Lectura con IA' });
    } finally {
      setAnalizando(false);
    }
  }, [token, notificarError]);

  const elegirArchivo = (lista) => {
    const imagen = lista?.[0];
    if (!imagen) return;
    if (!FORMATOS.includes(imagen.type)) {
      notificarError('La imagen debe ser JPG, PNG o WebP.', { titulo: 'Imagen no válida' });
      return;
    }
    if (imagen.size > MAX_BYTES) {
      notificarError('La imagen debe pesar menos de 5 MB.', { titulo: 'Imagen muy pesada' });
      return;
    }
    setArchivo(imagen);
    setVista(URL.createObjectURL(imagen));
    setAnalizado(false);
    // Un anuncio nuevo se lee de inmediato; al cambiar la imagen de uno ya
    // publicado se deja elegir, para no pisar lo que ya se corrigió.
    if (!anuncio) analizar(imagen);
  };

  const guardar = async (e) => {
    e.preventDefault();
    if (!anuncio && !archivo) {
      notificarError('Adjunta la imagen del anuncio.', { titulo: 'Falta la imagen' });
      return;
    }
    if (campos.titulo.trim().length < 3) {
      notificarError('Escribe un título de al menos 3 caracteres.', { titulo: 'Falta el título' });
      return;
    }
    setGuardando(true);
    try {
      const datos = new FormData();
      ['titulo', 'resumen', 'categoria', 'prioridad', 'fechaEvento', 'vigenteHasta'].forEach((campo) => datos.append(campo, campos[campo] || ''));
      datos.append('analizadoPorIA', String(analizado));
      if (archivo) datos.append('imagen', archivo);
      const respuesta = await apiJson(anuncio ? `/api/anuncios/${anuncio.id}` : '/api/anuncios', {
        token,
        method: anuncio ? 'PUT' : 'POST',
        body: datos,
      });
      notificarExito(
        puedePublicar
          ? (anuncio ? 'Anuncio actualizado.' : 'Anuncio publicado para todo el personal.')
          : (anuncio ? 'Cambios enviados. El anuncio vuelve a revisión.' : 'Anuncio enviado. Se publicará cuando lo apruebe un administrador.'),
        { titulo: 'Anuncios' },
      );
      onGuardado(respuesta.anuncio);
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo guardar' });
    } finally {
      setGuardando(false);
    }
  };

  return (
    <div className="anuncios__overlay" role="dialog" aria-modal="true" aria-label={anuncio ? 'Editar anuncio' : 'Nuevo anuncio'}
      onMouseDown={(e) => { if (e.target === e.currentTarget && !guardando) onCerrar(); }}>
      <form className="anuncios__editor" onSubmit={guardar}>
        <header className="anuncios__editor-cabecera">
          <div>
            <span className="dashboard-eyebrow">Anuncios</span>
            <h2>{anuncio ? 'Editar anuncio' : 'Nuevo anuncio'}</h2>
          </div>
          <button type="button" className="anuncios__icono-boton" onClick={onCerrar} disabled={guardando} aria-label="Cerrar"><FiX /></button>
        </header>

        <div className="anuncios__editor-cuerpo">
          <div className="anuncios__editor-imagen">
            <div
              className={`anuncios__zona ${arrastrando ? 'anuncios__zona--activa' : ''} ${vista || anuncio ? 'anuncios__zona--con-imagen' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setArrastrando(true); }}
              onDragLeave={() => setArrastrando(false)}
              onDrop={(e) => { e.preventDefault(); setArrastrando(false); elegirArchivo(e.dataTransfer.files); }}
              onClick={() => entradaRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); entradaRef.current?.click(); } }}
            >
              {vista
                ? <img src={vista} alt="Vista previa del anuncio" />
                : anuncio
                  ? <ImagenAnuncio token={token} anuncio={anuncio} className="anuncios__zona-imagen" alt={anuncio.titulo} />
                  : (
                    <div className="anuncios__zona-vacia">
                      <FiImage aria-hidden="true" />
                      <strong>Arrastra la imagen o haz clic</strong>
                      <small>JPG, PNG o WebP, hasta 5 MB</small>
                    </div>
                  )}
              {analizando && (
                <div className="anuncios__analizando" role="status">
                  <FiCpu aria-hidden="true" /> Leyendo la imagen con IA…
                </div>
              )}
            </div>
            <input ref={entradaRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { elegirArchivo(e.target.files); e.target.value = ''; }} />
            <div className="anuncios__zona-acciones">
              {(vista || anuncio) && (
                <button type="button" className="anuncios__boton-secundario" onClick={() => entradaRef.current?.click()} disabled={analizando || guardando}>
                  <FiImage aria-hidden="true" /> Cambiar imagen
                </button>
              )}
              {archivo && (
                <button type="button" className="anuncios__boton-secundario" onClick={() => analizar(archivo)} disabled={analizando || guardando}>
                  <FiRefreshCw aria-hidden="true" /> {analizado ? 'Volver a leer con IA' : 'Rellenar con IA'}
                </button>
              )}
            </div>
            {analizado && !analizando && (
              <p className="anuncios__aviso-ia"><FiCpu aria-hidden="true" /> La IA completó los campos. Revísalos y corrige lo que haga falta antes de publicar.</p>
            )}
          </div>

          <fieldset className="anuncios__campos" disabled={analizando || guardando}>
            <label>
              <span>Título</span>
              <input value={campos.titulo} onChange={cambiar('titulo')} maxLength={120} required placeholder="Ej. Charla de seguridad: trabajos en altura" />
            </label>
            <div className="anuncios__fila">
              <label>
                <span>Categoría</span>
                <select value={campos.categoria} onChange={cambiar('categoria')}>
                  {CATEGORIAS.map(({ id, etiqueta }) => <option key={id} value={id}>{etiqueta}</option>)}
                </select>
              </label>
              <label>
                <span>Prioridad</span>
                <select value={campos.prioridad} onChange={cambiar('prioridad')}>
                  <option value="normal">Normal</option>
                  <option value="importante">Importante</option>
                </select>
              </label>
            </div>
            <div className="anuncios__fila">
              <label>
                <span>Fecha del evento <em>(opcional)</em></span>
                <input type="date" value={campos.fechaEvento} onChange={cambiar('fechaEvento')} />
              </label>
              <label>
                <span>Mostrar hasta <em>(opcional)</em></span>
                <input type="date" value={campos.vigenteHasta} onChange={cambiar('vigenteHasta')} />
              </label>
            </div>
            <label className="anuncios__resumen">
              <span>Resumen</span>
              <textarea value={campos.resumen} onChange={cambiar('resumen')} rows={3} maxLength={1500} placeholder="Qué se anuncia, a quién va dirigido y qué debe hacer el personal." />
              <small className="anuncios__contador">{campos.resumen.length}/1500</small>
            </label>
          </fieldset>
        </div>

        <footer className="anuncios__editor-pie">
          <button type="button" className="anuncios__boton-secundario" onClick={onCerrar} disabled={guardando}>Cancelar</button>
          <button type="submit" className="anuncios__boton-principal" disabled={guardando || analizando}>
            {guardando ? 'Guardando…'
              : puedePublicar ? (anuncio ? 'Guardar cambios' : 'Publicar anuncio')
                : (anuncio ? 'Reenviar para aprobación' : 'Enviar para aprobación')}
          </button>
        </footer>
      </form>
    </div>
  );
}

const fechaLarga = (fecha) => new Date(fecha).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric' });

function Detalle({ token, anuncio, puedeGestionar, onCerrar, onEditar, onQuitar, onAprobar, onRechazar }) {
  useEffect(() => {
    const alPulsar = (e) => { if (e.key === 'Escape') onCerrar(); };
    document.addEventListener('keydown', alPulsar);
    return () => document.removeEventListener('keydown', alPulsar);
  }, [onCerrar]);
  const sinPublicar = anuncio.estado === 'pendiente' || anuncio.estado === 'rechazado';
  const autorPuedeEditar = anuncio.propio && sinPublicar;
  return (
    <div className="anuncios__overlay" role="dialog" aria-modal="true" aria-label={anuncio.titulo}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onCerrar(); }}>
      <article className="anuncios__detalle">
        <ImagenAnuncio token={token} anuncio={anuncio} className="anuncios__detalle-imagen" alt={anuncio.titulo} />
        <div className="anuncios__detalle-texto">
          <div className="anuncios__detalle-cabecera">
            <Etiquetas anuncio={anuncio} />
            <button type="button" className="anuncios__icono-boton" onClick={onCerrar} aria-label="Cerrar"><FiX /></button>
          </div>
          <h2>{anuncio.titulo}</h2>
          {anuncio.resumen && <p>{anuncio.resumen}</p>}
          {anuncio.estado === 'rechazado' && anuncio.motivoRechazo && (
            <p className="anuncios__motivo"><strong>Motivo{anuncio.revisadoPor ? ` (${anuncio.revisadoPor})` : ''}:</strong> {anuncio.motivoRechazo}</p>
          )}
          <ul className="anuncios__datos">
            {anuncio.fechaEvento && <li><FiCalendar aria-hidden="true" /> Fecha: {fechaCorta(anuncio.fechaEvento)}</li>}
            {anuncio.vigenteHasta && <li><FiClock aria-hidden="true" /> Visible hasta el {fechaCorta(anuncio.vigenteHasta)}</li>}
            <li>
              {sinPublicar ? `Propuesto el ${fechaLarga(anuncio.creadoEn)}` : `Publicado el ${fechaLarga(anuncio.publicadoEn || anuncio.creadoEn)}`}
              {anuncio.autor ? ` por ${anuncio.autor}` : ''}
            </li>
          </ul>
          {(puedeGestionar || autorPuedeEditar) && (
            // La acción principal va arriba a todo el ancho; las secundarias,
            // debajo y a la mitad cada una.
            <div className="anuncios__acciones">
              {puedeGestionar && anuncio.estado === 'pendiente' && (
                <button type="button" className="anuncios__boton-principal anuncios__acciones-principal" onClick={onAprobar}>
                  <FiCheck aria-hidden="true" /> Aprobar y publicar
                </button>
              )}
              <button type="button" className="anuncios__boton-secundario" onClick={onEditar}><FiEdit3 aria-hidden="true" /> Editar</button>
              {puedeGestionar && anuncio.estado === 'pendiente' ? (
                <button type="button" className="anuncios__boton-contorno" onClick={onRechazar}><FiX aria-hidden="true" /> Rechazar</button>
              ) : (
                <button type="button" className="anuncios__boton-contorno" onClick={onQuitar}>
                  <FiTrash2 aria-hidden="true" /> {puedeGestionar ? 'Quitar' : 'Retirar'}
                </button>
              )}
            </div>
          )}
        </div>
      </article>
    </div>
  );
}

function Tarjeta({ token, anuncio, onAbrir }) {
  return (
    <button type="button" className={`anuncios__tarjeta ${anuncio.prioridad === 'importante' ? 'anuncios__tarjeta--importante' : ''} ${anuncio.estado === 'publicado' && !anuncio.vigente ? 'anuncios__tarjeta--vencida' : ''}`} onClick={() => onAbrir(anuncio)}>
      <ImagenAnuncio token={token} anuncio={anuncio} className="anuncios__tarjeta-imagen" alt="" />
      <div className="anuncios__tarjeta-texto">
        <Etiquetas anuncio={anuncio} />
        <strong>{anuncio.titulo}</strong>
        {anuncio.resumen && <p>{anuncio.resumen}</p>}
        <small>
          {anuncio.estado !== 'publicado'
            ? <>Propuesto por {anuncio.autor || 'un usuario'} el {new Date(anuncio.creadoEn).toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })}</>
            : anuncio.fechaEvento
              ? <><FiCalendar aria-hidden="true" /> {fechaCorta(anuncio.fechaEvento)}</>
              : <>Publicado el {new Date(anuncio.publicadoEn || anuncio.creadoEn).toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })}</>}
        </small>
      </div>
    </button>
  );
}

export default function Anuncios({ token }) {
  const { notificarError, notificarExito } = useNotification();
  const [anuncios, setAnuncios] = useState([]);
  const [pendientes, setPendientes] = useState([]);
  const [misPropuestas, setMisPropuestas] = useState([]);
  const [puedeGestionar, setPuedeGestionar] = useState(false);
  const [cargando, setCargando] = useState(true);
  const [verVencidos, setVerVencidos] = useState(false);
  const [filtro, setFiltro] = useState('todas');
  const [abierto, setAbierto] = useState(null);
  const [editando, setEditando] = useState(null); // null | 'nuevo' | anuncio
  const [porQuitar, setPorQuitar] = useState(null);
  const [porRechazar, setPorRechazar] = useState(null);
  const [motivo, setMotivo] = useState('');
  const [revisando, setRevisando] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const datos = await apiJson(`/api/anuncios${verVencidos ? '?todos=1' : ''}`, { token, cache: 'no-store' });
      setAnuncios(datos.anuncios || []);
      setPendientes(datos.pendientes || []);
      setMisPropuestas(datos.misPropuestas || []);
      setPuedeGestionar(datos.puedeGestionar === true);
    } catch (error) {
      notificarError(error.message, { titulo: 'Anuncios' });
    } finally {
      setCargando(false);
    }
  }, [token, verVencidos, notificarError]);

  useEffect(() => { cargar(); }, [cargar]);

  const visibles = useMemo(
    () => (filtro === 'todas' ? anuncios : anuncios.filter((a) => a.categoria === filtro)),
    [anuncios, filtro],
  );
  const categoriasPresentes = useMemo(() => CATEGORIAS.filter(({ id }) => anuncios.some((a) => a.categoria === id)), [anuncios]);
  const hayOtrasSecciones = (puedeGestionar && pendientes.length > 0) || misPropuestas.length > 0;

  const quitar = async () => {
    const anuncio = porQuitar;
    setPorQuitar(null);
    try {
      await apiJson(`/api/anuncios/${anuncio.id}`, { token, method: 'DELETE' });
      setAbierto(null);
      notificarExito(anuncio.estado === 'publicado' ? 'Anuncio quitado.' : 'Propuesta retirada.', { titulo: 'Anuncios' });
      cargar();
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo quitar' });
    }
  };

  const revisar = async (anuncio, accion) => {
    setRevisando(true);
    try {
      await apiJson(`/api/anuncios/${anuncio.id}/revision`, { token, method: 'POST', cuerpo: { accion, motivo } });
      notificarExito(accion === 'aprobar' ? 'Anuncio aprobado y publicado para todo el personal.' : 'Propuesta rechazada. Se avisó a su autor.', { titulo: 'Anuncios' });
      setAbierto(null);
      setPorRechazar(null);
      setMotivo('');
      cargar();
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo revisar' });
    } finally {
      setRevisando(false);
    }
  };

  const alGuardar = () => {
    setEditando(null);
    setAbierto(null);
    cargar();
  };

  return (
    <section className="anuncios">
      <header className="anuncios__cabecera">
        <div>
          <span className="dashboard-eyebrow">Comunicados internos</span>
          <h1>Anuncios</h1>
          <p>
            Comunicados de QHSE, operaciones, recursos humanos y capacitaciones para todo el personal.
            {!puedeGestionar && ' Puedes proponer uno: se publica cuando lo aprueba un administrador.'}
          </p>
        </div>
        <div className="anuncios__cabecera-acciones">
          {puedeGestionar && (
            <label className="anuncios__interruptor">
              <input type="checkbox" checked={verVencidos} onChange={(e) => setVerVencidos(e.target.checked)} />
              <span>Mostrar vencidos</span>
            </label>
          )}
          <button type="button" className="anuncios__boton-principal" onClick={() => setEditando('nuevo')}>
            <FiPlus aria-hidden="true" /> {puedeGestionar ? 'Nuevo anuncio' : 'Proponer anuncio'}
          </button>
        </div>
      </header>

      {puedeGestionar && pendientes.length > 0 && (
        <div className="anuncios__seccion">
          <h2 className="anuncios__seccion-titulo">Por aprobar <span>{pendientes.length}</span></h2>
          <div className="anuncios__rejilla">
            {pendientes.map((anuncio) => <Tarjeta key={anuncio.id} token={token} anuncio={anuncio} onAbrir={setAbierto} />)}
          </div>
        </div>
      )}

      {misPropuestas.length > 0 && (
        <div className="anuncios__seccion">
          <h2 className="anuncios__seccion-titulo">Tus propuestas <span>{misPropuestas.length}</span></h2>
          <div className="anuncios__rejilla">
            {misPropuestas.map((anuncio) => <Tarjeta key={anuncio.id} token={token} anuncio={anuncio} onAbrir={setAbierto} />)}
          </div>
        </div>
      )}

      <div className="anuncios__seccion">
        {hayOtrasSecciones && <h2 className="anuncios__seccion-titulo">Publicados</h2>}
        {categoriasPresentes.length > 1 && (
          <div className="anuncios__filtros" role="group" aria-label="Filtrar por categoría">
            {[{ id: 'todas', etiqueta: 'Todas' }, ...categoriasPresentes].map(({ id, etiqueta }) => (
              <button key={id} type="button" className={filtro === id ? 'activo' : ''} aria-pressed={filtro === id} onClick={() => setFiltro(id)}>{etiqueta}</button>
            ))}
          </div>
        )}

        {cargando ? (
          <div className="anuncios__rejilla" aria-busy="true">
            {[0, 1, 2].map((i) => <div key={i} className="anuncios__tarjeta anuncios__tarjeta--esqueleto" />)}
          </div>
        ) : visibles.length === 0 ? (
          <div className="anuncios__vacio">
            <LuMegaphone aria-hidden="true" />
            <strong>No hay anuncios vigentes</strong>
            <p>{puedeGestionar ? 'Publica el primero con «Nuevo anuncio»: sube la imagen y la IA completa los datos.' : 'Cuando se publique un comunicado aparecerá aquí.'}</p>
          </div>
        ) : (
          <div className="anuncios__rejilla">
            {visibles.map((anuncio) => <Tarjeta key={anuncio.id} token={token} anuncio={anuncio} onAbrir={setAbierto} />)}
          </div>
        )}
      </div>

      {abierto && !editando && !porRechazar && !porQuitar && (
        <Detalle token={token} anuncio={abierto} puedeGestionar={puedeGestionar}
          onCerrar={() => setAbierto(null)} onEditar={() => setEditando(abierto)} onQuitar={() => setPorQuitar(abierto)}
          onAprobar={() => revisar(abierto, 'aprobar')} onRechazar={() => { setMotivo(''); setPorRechazar(abierto); }} />
      )}
      {editando && (
        <Editor token={token} anuncio={editando === 'nuevo' ? null : editando} puedePublicar={puedeGestionar}
          onCerrar={() => setEditando(null)} onGuardado={alGuardar} />
      )}
      {porRechazar && (
        <div className="anuncios__overlay" role="dialog" aria-modal="true" aria-label="Rechazar anuncio"
          onMouseDown={(e) => { if (e.target === e.currentTarget && !revisando) setPorRechazar(null); }}>
          <form className="anuncios__confirmar" onSubmit={(e) => { e.preventDefault(); revisar(porRechazar, 'rechazar'); }}>
            <h2>Rechazar propuesta</h2>
            <p>«{porRechazar.titulo}» no se publicará. Su autor verá el motivo y podrá corregirla y reenviarla.</p>
            <label className="anuncios__motivo-campo">
              <span>Motivo</span>
              <textarea value={motivo} onChange={(e) => setMotivo(e.target.value)} rows={3} maxLength={300} required minLength={5}
                placeholder="Ej. La fecha no coincide con el cronograma de QHSE." autoFocus />
            </label>
            <div className="anuncios__detalle-acciones">
              <button type="button" className="anuncios__boton-secundario" onClick={() => setPorRechazar(null)} disabled={revisando}>Cancelar</button>
              <button type="submit" className="anuncios__boton-peligro" disabled={revisando || motivo.trim().length < 5}><FiX aria-hidden="true" /> Rechazar</button>
            </div>
          </form>
        </div>
      )}
      {porQuitar && (
        <div className="anuncios__overlay" role="alertdialog" aria-modal="true" aria-label="Quitar anuncio"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setPorQuitar(null); }}>
          <div className="anuncios__confirmar">
            <h2>{porQuitar.estado === 'publicado' ? '¿Quitar este anuncio?' : '¿Retirar esta propuesta?'}</h2>
            <p>«{porQuitar.titulo}» {porQuitar.estado === 'publicado' ? 'dejará de verse para todo el personal' : 'se eliminará'}. Esta acción no se puede deshacer.</p>
            <div className="anuncios__detalle-acciones">
              <button type="button" className="anuncios__boton-secundario" onClick={() => setPorQuitar(null)}>Cancelar</button>
              <button type="button" className="anuncios__boton-peligro" onClick={quitar}><FiTrash2 aria-hidden="true" /> {porQuitar.estado === 'publicado' ? 'Quitar' : 'Retirar'}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
