import { useEffect, useRef, useState } from 'react';
import { FiImage, FiLock, FiSend, FiX, FiAlertTriangle, FiFileText } from 'react-icons/fi';
import { apiFetch } from '../services/api';
import { useNotification } from '../context/NotificationContext';

// Buzón anónimo de sugerencias de mejora. La sugerencia se guarda sin datos
// del usuario; solo los administradores la ven en Auditoría → Sugerencias.

// `permiso` indica qué módulo debe tener el rol para ver la categoría; las
// que no lo tienen se muestran a todos.
export const CATEGORIAS_SUGERENCIA = [
  { id: 'asistente', etiqueta: 'Asistente IA' },
  { id: 'documentos', etiqueta: 'Archivos y documentos', permiso: 'archivos' },
  { id: 'recursos', etiqueta: 'Software y manuales', permiso: 'recursos' },
  { id: 'starlink', etiqueta: 'Starlink', permiso: 'starlink' },
  { id: 'interfaz', etiqueta: 'Diseño y facilidad de uso' },
  { id: 'otro', etiqueta: 'Otro' },
];
const TEMA = { min: 3, max: 60 };

const TITULO = { min: 8, max: 120 };
const DESCRIPCION = { min: 30, max: 3000 };
const MAX_IMAGENES = 3;
const LADO_MAXIMO = 1600;
const BYTES_MAXIMOS = 2 * 1024 * 1024;

const cargarImagen = (archivo) => new Promise((resolver, rechazar) => {
  const url = URL.createObjectURL(archivo);
  const imagen = new Image();
  imagen.onload = () => { URL.revokeObjectURL(url); resolver(imagen); };
  imagen.onerror = () => { URL.revokeObjectURL(url); rechazar(new Error('imagen')); };
  imagen.src = url;
});

const lienzoABlob = (lienzo, tipo, calidad) => new Promise((resolver) => lienzo.toBlob(resolver, tipo, calidad));

// Reduce la imagen y la vuelve a codificar. Además de bajar el peso, esto
// elimina los metadatos del archivo original (cámara, ubicación GPS, autor).
async function prepararImagen(archivo) {
  const imagen = await cargarImagen(archivo);
  const escala = Math.min(1, LADO_MAXIMO / Math.max(imagen.naturalWidth, imagen.naturalHeight));
  const lienzo = document.createElement('canvas');
  lienzo.width = Math.max(1, Math.round(imagen.naturalWidth * escala));
  lienzo.height = Math.max(1, Math.round(imagen.naturalHeight * escala));
  const contexto = lienzo.getContext('2d');
  contexto.fillStyle = '#ffffff';
  contexto.fillRect(0, 0, lienzo.width, lienzo.height);
  contexto.drawImage(imagen, 0, 0, lienzo.width, lienzo.height);

  for (const calidad of [0.85, 0.72, 0.6]) {
    let blob = await lienzoABlob(lienzo, 'image/webp', calidad);
    if (!blob || blob.type !== 'image/webp') blob = await lienzoABlob(lienzo, 'image/jpeg', calidad);
    if (blob && blob.size <= BYTES_MAXIMOS) return blob;
  }
  throw new Error('pesada');
}

// El borrador (solo texto) se guarda en este navegador, por usuario. Nunca se
// envía al servidor hasta que la persona pulsa "Enviar sugerencia".
const claveBorrador = (uid) => `buzon_sugerencia_borrador_${uid || 'anonimo'}`;

function leerBorrador(uid) {
  try {
    const borrador = JSON.parse(localStorage.getItem(claveBorrador(uid)) || 'null');
    return borrador && typeof borrador === 'object' ? borrador : null;
  } catch {
    return null;
  }
}

export default function BuzonSugerencias({ token, uid, onCerrar, permisos = {} }) {
  const categoriasVisibles = CATEGORIAS_SUGERENCIA.filter(({ permiso }) => !permiso || permisos[permiso]);
  const { notificarExito, notificarError, notificarInfo } = useNotification();
  const [borradorInicial] = useState(() => leerBorrador(uid));
  const categoriaInicial = categoriasVisibles.some((c) => c.id === borradorInicial?.categoria) ? borradorInicial.categoria : '';
  const [categoria, setCategoria] = useState(categoriaInicial);
  const [tema, setTema] = useState(borradorInicial?.tema || '');
  const [titulo, setTitulo] = useState(borradorInicial?.titulo || '');
  const [descripcion, setDescripcion] = useState(borradorInicial?.descripcion || '');
  const [borradorRecuperado, setBorradorRecuperado] = useState(Boolean(borradorInicial));
  const [confirmarSalida, setConfirmarSalida] = useState(false);
  const [imagenes, setImagenes] = useState([]);
  const [procesando, setProcesando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [intentoEnviar, setIntentoEnviar] = useState(false);
  const entradaRef = useRef(null);

  const hayCambios = Boolean(categoria || tema.trim() || titulo.trim() || descripcion.trim() || imagenes.length);

  // Libera las vistas previas al quitar imágenes o cerrar el modal.
  const imagenesRef = useRef(imagenes);
  imagenesRef.current = imagenes;
  useEffect(() => () => imagenesRef.current.forEach((imagen) => URL.revokeObjectURL(imagen.vista)), []);

  const hayTexto = Boolean(categoria || tema.trim() || titulo.trim() || descripcion.trim());

  const borrarBorrador = () => {
    try { localStorage.removeItem(claveBorrador(uid)); } catch { /* noop */ }
  };

  const cerrar = () => {
    if (enviando) return;
    if (hayCambios) {
      setConfirmarSalida(true);
      return;
    }
    borrarBorrador();
    onCerrar();
  };

  const guardarBorradorYSalir = () => {
    try {
      localStorage.setItem(claveBorrador(uid), JSON.stringify({ categoria, tema, titulo, descripcion, fecha: new Date().toISOString() }));
      notificarInfo('Tu borrador quedó guardado en este navegador. Lo verás al volver a abrir el buzón.', { titulo: 'Borrador guardado' });
    } catch {
      notificarError('No se pudo guardar el borrador en este navegador.');
      return;
    }
    onCerrar();
  };

  const descartarYSalir = () => {
    borrarBorrador();
    onCerrar();
  };

  const descartarBorradorRecuperado = () => {
    borrarBorrador();
    setCategoria('');
    setTema('');
    setTitulo('');
    setDescripcion('');
    setBorradorRecuperado(false);
  };

  useEffect(() => {
    const alPresionar = (evento) => {
      if (evento.key !== 'Escape') return;
      if (confirmarSalida) setConfirmarSalida(false);
      else cerrar();
    };
    document.addEventListener('keydown', alPresionar);
    return () => document.removeEventListener('keydown', alPresionar);
  });

  const agregarImagenes = async (archivos) => {
    const disponibles = MAX_IMAGENES - imagenes.length;
    const elegidos = Array.from(archivos || []);
    if (!elegidos.length) return;
    if (elegidos.length > disponibles) {
      notificarError(`Puedes adjuntar hasta ${MAX_IMAGENES} imágenes.`, { titulo: 'Demasiadas imágenes' });
    }
    setProcesando(true);
    const nuevas = [];
    for (const archivo of elegidos.slice(0, disponibles)) {
      if (!/^image\/(png|jpe?g|webp|gif|bmp)$/i.test(archivo.type)) {
        notificarError(`"${archivo.name}" no es una imagen compatible (usa JPG, PNG o WebP).`, { titulo: 'Imagen no válida' });
        continue;
      }
      try {
        const blob = await prepararImagen(archivo);
        nuevas.push({ id: `${archivo.name}-${archivo.lastModified}-${Math.random()}`, nombre: archivo.name, blob, vista: URL.createObjectURL(blob) });
      } catch {
        notificarError(`No se pudo procesar "${archivo.name}". Prueba con otra imagen.`, { titulo: 'Imagen no válida' });
      }
    }
    setImagenes((actuales) => [...actuales, ...nuevas].slice(0, MAX_IMAGENES));
    setProcesando(false);
    if (entradaRef.current) entradaRef.current.value = '';
  };

  const quitarImagen = (id) => {
    setImagenes((actuales) => {
      const quitada = actuales.find((imagen) => imagen.id === id);
      if (quitada) URL.revokeObjectURL(quitada.vista);
      return actuales.filter((imagen) => imagen.id !== id);
    });
  };

  const tituloLimpio = titulo.trim();
  const descripcionLimpia = descripcion.trim();
  const temaLimpio = tema.trim();
  const errores = {
    categoria: !categoria ? 'Elige una categoría.' : '',
    tema: categoria === 'otro' && temaLimpio.length < TEMA.min ? `Escribe sobre qué es (mínimo ${TEMA.min} caracteres).` : '',
    titulo: tituloLimpio.length < TITULO.min ? `Escribe al menos ${TITULO.min} caracteres.` : '',
    descripcion: descripcionLimpia.length < DESCRIPCION.min
      ? `Cuéntanos un poco más (mínimo ${DESCRIPCION.min} caracteres, llevas ${descripcionLimpia.length}).`
      : '',
  };
  const valido = !errores.categoria && !errores.tema && !errores.titulo && !errores.descripcion;

  const enviar = async (evento) => {
    evento.preventDefault();
    setIntentoEnviar(true);
    if (!valido || enviando || procesando) return;
    setEnviando(true);
    try {
      const datos = new FormData();
      datos.append('categoria', categoria);
      if (categoria === 'otro') datos.append('tema', temaLimpio);
      datos.append('titulo', tituloLimpio);
      datos.append('descripcion', descripcionLimpia);
      imagenes.forEach((imagen, indice) => {
        const extension = imagen.blob.type === 'image/webp' ? 'webp' : 'jpg';
        datos.append('imagenes', imagen.blob, `imagen-${indice + 1}.${extension}`);
      });
      const res = await apiFetch('/api/sugerencias', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: datos,
      });
      const respuesta = await res.json().catch(() => ({}));
      if (!res.ok || !respuesta.ok) throw new Error(respuesta.error || 'No se pudo enviar la sugerencia.');
      borrarBorrador();
      notificarExito('Gracias. El equipo revisará tu sugerencia.', { titulo: 'Sugerencia enviada' });
      onCerrar();
    } catch (error) {
      notificarError(error.message || 'No se pudo enviar la sugerencia.', { titulo: 'Sugerencia no enviada' });
      setEnviando(false);
    }
  };

  return (
    <div
      className="modal-overlay modal-monitoreo-pozo-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="buzon-sugerencias-titulo"
      onMouseDown={(evento) => { if (evento.target === evento.currentTarget) cerrar(); }}
    >
      <div className="modal-monitoreo-pozo buzon-sugerencias">
        <header className="modal-monitoreo-pozo-header">
          <div>
            <span className="dashboard-eyebrow" id="buzon-sugerencias-titulo">Sugerir una mejora</span>
          </div>
          <button type="button" className="modal-monitoreo-pozo-close" onClick={cerrar} aria-label="Cerrar" disabled={enviando}>
            <FiX aria-hidden="true" />
          </button>
        </header>

        <div className="modal-monitoreo-pozo-body">
          <p className="buzon-sugerencias__anonimo">
            <FiLock aria-hidden="true" />
            <span>
              <strong>Tu sugerencia es anónima.</strong> No se guarda tu nombre, correo ni rol; solo los administradores la leen.
              Evita escribir datos que te identifiquen si prefieres no ser reconocido.
            </span>
          </p>

          {borradorRecuperado && (
            <div className="buzon-sugerencias__borrador">
              <FiFileText aria-hidden="true" />
              <span>Recuperamos el borrador que guardaste. Las imágenes no se guardan, agrégalas de nuevo si las necesitas.</span>
              <button type="button" onClick={descartarBorradorRecuperado}>Empezar de cero</button>
            </div>
          )}

          <form className="buzon-sugerencias__form" onSubmit={enviar} noValidate>
            <fieldset className="buzon-sugerencias__campo">
              <legend>¿Sobre qué parte del sistema?</legend>
              <div className="buzon-sugerencias__categorias">
                {categoriasVisibles.map(({ id, etiqueta }) => (
                  <label key={id} className={`buzon-sugerencias__categoria${categoria === id ? ' is-activa' : ''}`}>
                    <input type="radio" name="categoria" value={id} checked={categoria === id} onChange={() => setCategoria(id)} disabled={enviando} />
                    {etiqueta}
                  </label>
                ))}
              </div>
              {intentoEnviar && errores.categoria && <small className="buzon-sugerencias__error">{errores.categoria}</small>}
              {categoria === 'otro' && (
                <label className="buzon-sugerencias__tema">
                  <span>¿Sobre qué parte es?</span>
                  <input
                    className="modal-monitoreo-pozo-input"
                    value={tema}
                    maxLength={TEMA.max}
                    onChange={(evento) => setTema(evento.target.value)}
                    placeholder="Ej.: Monitoreo de pozos, notificaciones, inicio de sesión"
                    disabled={enviando}
                    autoFocus
                    aria-invalid={Boolean(intentoEnviar && errores.tema)}
                  />
                  {intentoEnviar && errores.tema && <small className="buzon-sugerencias__error">{errores.tema}</small>}
                </label>
              )}
            </fieldset>

            <label className="buzon-sugerencias__campo">
              <span>Título</span>
              <input
                className="modal-monitoreo-pozo-input"
                value={titulo}
                maxLength={TITULO.max}
                onChange={(evento) => setTitulo(evento.target.value)}
                placeholder="Ej.: Poder filtrar los manuales por equipo"
                disabled={enviando}
                aria-invalid={Boolean(intentoEnviar && errores.titulo)}
              />
              <small className={intentoEnviar && errores.titulo ? 'buzon-sugerencias__error' : 'buzon-sugerencias__ayuda'}>
                {intentoEnviar && errores.titulo ? errores.titulo : `${tituloLimpio.length}/${TITULO.max}`}
              </small>
            </label>

            <label className="buzon-sugerencias__campo">
              <span>Descripción</span>
              <textarea
                className="modal-monitoreo-pozo-input buzon-sugerencias__descripcion"
                value={descripcion}
                maxLength={DESCRIPCION.max}
                onChange={(evento) => setDescripcion(evento.target.value)}
                placeholder={'¿Qué problema encontraste o qué te gustaría mejorar?\n¿Cómo te imaginas la solución?\n¿En qué te ayudaría en tu trabajo?'}
                rows={6}
                disabled={enviando}
                aria-invalid={Boolean(intentoEnviar && errores.descripcion)}
              />
              <small className={intentoEnviar && errores.descripcion ? 'buzon-sugerencias__error' : 'buzon-sugerencias__ayuda'}>
                {intentoEnviar && errores.descripcion ? errores.descripcion : `${descripcionLimpia.length}/${DESCRIPCION.max}`}
              </small>
            </label>

            <div className="buzon-sugerencias__campo">
              <span>Imágenes <small className="buzon-sugerencias__ayuda">(opcional, hasta {MAX_IMAGENES})</small></span>
              <div className="buzon-sugerencias__imagenes">
                {imagenes.map((imagen) => (
                  <figure key={imagen.id} className="buzon-sugerencias__miniatura">
                    <img src={imagen.vista} alt={`Vista previa de ${imagen.nombre}`} />
                    <button type="button" onClick={() => quitarImagen(imagen.id)} aria-label={`Quitar ${imagen.nombre}`} disabled={enviando}>
                      <FiX aria-hidden="true" />
                    </button>
                  </figure>
                ))}
                {imagenes.length < MAX_IMAGENES && (
                  <label className={`buzon-sugerencias__agregar${procesando ? ' is-procesando' : ''}`}>
                    <input
                      ref={entradaRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      onChange={(evento) => agregarImagenes(evento.target.files)}
                      disabled={enviando || procesando}
                    />
                    <FiImage aria-hidden="true" />
                    <span>{procesando ? 'Preparando…' : 'Agregar imagen'}</span>
                  </label>
                )}
              </div>
              <p className="buzon-sugerencias__aviso">
                <FiAlertTriangle aria-hidden="true" />
                <span>Antes de adjuntar una captura revisa que no muestre contraseñas, credenciales, datos de clientes ni tu nombre. Las imágenes se envían sin sus metadatos (ubicación, cámara).</span>
              </p>
            </div>

            <div className="modal-monitoreo-pozo-actions">
              <button type="button" className="btn-monitoreo-pozo-cancel" onClick={cerrar} disabled={enviando}>Cancelar</button>
              <button type="submit" className="profile-primary-button buzon-sugerencias__enviar" disabled={enviando || procesando}>
                <FiSend aria-hidden="true" /> {enviando ? 'Enviando…' : 'Enviar sugerencia'}
              </button>
            </div>
          </form>
        </div>

        {confirmarSalida && (
          <div className="buzon-sugerencias__confirmar" role="alertdialog" aria-modal="true" aria-labelledby="buzon-confirmar-titulo" aria-describedby="buzon-confirmar-texto">
            <div className="buzon-sugerencias__confirmar-caja">
              <h3 id="buzon-confirmar-titulo">¿Salir sin enviar la sugerencia?</h3>
              <p id="buzon-confirmar-texto">
                {hayTexto
                  ? 'Puedes guardar lo que escribiste como borrador y terminarlo después.'
                  : 'Las imágenes que agregaste se perderán.'}
                {hayTexto && imagenes.length > 0 && ' Las imágenes no se guardan en el borrador.'}
              </p>
              <div className="buzon-sugerencias__confirmar-acciones">
                <button type="button" className="buzon-sugerencias__descartar" onClick={descartarYSalir}>Descartar</button>
                <span className="buzon-sugerencias__confirmar-espacio" />
                <button type="button" className="btn-monitoreo-pozo-cancel" onClick={() => setConfirmarSalida(false)} autoFocus>Seguir escribiendo</button>
                {hayTexto && (
                  <button type="button" className="profile-primary-button" onClick={guardarBorradorYSalir}>Guardar borrador</button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
