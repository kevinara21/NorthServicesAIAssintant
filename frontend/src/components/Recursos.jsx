import { useEffect, useMemo, useState } from 'react';
import { FiBookOpen, FiBox, FiCheckCircle, FiClock, FiEdit, FiLayers, FiSearch, FiTrash2, FiUploadCloud } from 'react-icons/fi';
import { apiFetch } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import OilLoader from './common/OilLoader';

function formatearFecha(valor) {
  if (!valor) return 'Sin fecha';
  const fecha = valor?.toDate ? valor.toDate() : new Date(valor?._seconds ? valor._seconds * 1000 : valor);
  if (Number.isNaN(fecha.getTime())) return 'Sin fecha';
  return fecha.toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' });
}

function normalizarVersiones(recurso) {
  if (Array.isArray(recurso.versiones) && recurso.versiones.length) return recurso.versiones;
  if (recurso.software || recurso.manual || recurso.version) {
    return [{
      id: recurso.versionActivaId || `legacy-${recurso.id}`,
      version: recurso.version || 'v1.0',
      descripcion: recurso.descripcion || '',
      software: recurso.software || null,
      manual: recurso.manual || null,
      fechaPublicacion: recurso.fechaPublicacion || null,
      activo: true,
    }];
  }
  return [];
}

export default function Recursos({ token, uid, esAdministrador }) {
  const [recursos, setRecursos] = useState([]);
  const [busqueda, setBusqueda] = useState('');
  const [cargando, setCargando] = useState(true);
  const [confirmacion, setConfirmacion] = useState({ visible: false, titulo: '', mensaje: '', onConfirm: null });
  const [editando, setEditando] = useState(null);
  const [descripcionEditada, setDescripcionEditada] = useState('');
  const [guardandoDescripcion, setGuardandoDescripcion] = useState(false);
  const [versionesModal, setVersionesModal] = useState(null);
  const [versiones, setVersiones] = useState([]);
  const [cargandoVersiones, setCargandoVersiones] = useState(false);
  const [nuevaVersion, setNuevaVersion] = useState({ version: '', descripcion: '', zip: null, pdf: null });
  const [subiendoVersion, setSubiendoVersion] = useState(false);
  const { notificarError, notificarExito } = useNotification();

  const puedeEliminar = (recurso) => esAdministrador || Boolean(uid && recurso.propietarioUid === uid);

  const cargarRecursos = async () => {
    setCargando(true);
    try {
      const respuesta = await apiFetch('/api/recursos', { headers: { Authorization: `Bearer ${token}` } });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudieron cargar los recursos.');
      setRecursos(data.recursos || []);
    } catch (error) { notificarError(error.message, { titulo: 'No se pudieron cargar los recursos' }); }
    finally { setCargando(false); }
  };

  useEffect(() => { cargarRecursos(); }, []);

  const recursosFiltrados = useMemo(() => {
    const termino = busqueda.trim().toLowerCase();
    if (!termino) return recursos;
    return recursos.filter((recurso) => [recurso.nombre, recurso.descripcion, recurso.version, recurso.software?.nombreArchivo, recurso.manual?.nombreArchivo]
      .filter(Boolean).some((valor) => valor.toLowerCase().includes(termino)));
  }, [busqueda, recursos]);

  const descargar = async (recurso, tipo) => {
    try {
      const respuesta = await apiFetch(`/api/recursos/${recurso.id}/${tipo}/download`, { headers: { Authorization: `Bearer ${token}` } });
      if (!respuesta.ok) throw new Error((await respuesta.json()).error || 'No se pudo descargar el recurso.');
      const url = URL.createObjectURL(await respuesta.blob());
      const enlace = document.createElement('a');
      enlace.href = url;
      enlace.download = tipo === 'manual' ? recurso.manual?.nombreArchivo : recurso.software?.nombreArchivo;
      enlace.click();
      URL.revokeObjectURL(url);
    } catch (error) { notificarError(error.message, { titulo: 'Error de descarga' }); }
  };

  const eliminar = async (recurso) => {
    setConfirmacion({
      visible: true,
      titulo: `¿Eliminar "${recurso.nombre}"?`,
      mensaje: 'Se borrarán el software, el manual y toda su información indexada para la IA. Esta acción es permanente.',
      onConfirm: async () => {
        setConfirmacion({ visible: false });
        try {
          const respuesta = await apiFetch(`/api/admin/recursos/${recurso.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
          const data = await respuesta.json();
          if (!respuesta.ok) throw new Error(data.error || 'No se pudo eliminar el recurso.');
          setRecursos((actual) => actual.filter((item) => item.id !== recurso.id));
          notificarExito(data.mensaje, { titulo: 'Recurso eliminado' });
        } catch (error) { notificarError(error.message, { titulo: 'No se pudo eliminar' }); }
      },
    });
  };

  const guardarDescripcion = async () => {
    const recurso = versionesModal || editando;
    if (!recurso) return;
    const descripcion = descripcionEditada.trim();
    if (!descripcion) return notificarError('La descripción no puede quedar vacía.', { titulo: 'Descripción inválida' });
    setGuardandoDescripcion(true);
    try {
      const respuesta = await apiFetch(`/api/admin/recursos/${recurso.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ descripcion }),
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo actualizar la descripción.');
      const nuevaDesc = data.descripcion || descripcion;
      setRecursos((actual) => actual.map((item) => item.id === recurso.id ? { ...item, descripcion: nuevaDesc } : item));
      setVersionesModal((actual) => (actual?.id === recurso.id ? { ...actual, descripcion: nuevaDesc } : actual));
      setEditando(null);
      notificarExito(data.mensaje || 'Descripción actualizada.', { titulo: 'Recurso actualizado' });
    } catch (error) { notificarError(error.message, { titulo: 'No se pudo editar' }); }
    finally { setGuardandoDescripcion(false); }
  };

  const abrirVersiones = async (recurso) => {
    setVersionesModal(recurso);
    setDescripcionEditada(recurso.descripcion || '');
    setNuevaVersion({ version: '', descripcion: '', zip: null, pdf: null });
    setCargandoVersiones(true);
    try {
      const respuesta = await apiFetch(`/api/recursos/${recurso.id}/versiones`, { headers: { Authorization: `Bearer ${token}` } });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudieron cargar las versiones.');
      setVersiones(data.versiones || []);
    } catch (error) {
      setVersiones(normalizarVersiones(recurso));
      notificarError(error.message, { titulo: 'No se pudieron cargar las versiones' });
    } finally { setCargandoVersiones(false); }
  };

  const refrescarVersiones = async (recursoId) => {
    const respuesta = await apiFetch(`/api/recursos/${recursoId}/versiones`, { headers: { Authorization: `Bearer ${token}` } });
    const data = await respuesta.json();
    if (respuesta.ok) setVersiones(data.versiones || []);
    await cargarRecursos();
  };

  const subirNuevaVersion = async () => {
    if (!versionesModal) return;
    if (!nuevaVersion.version.trim()) return notificarError('La versión es obligatoria.', { titulo: 'Datos incompletos' });
    if (!nuevaVersion.zip && !nuevaVersion.pdf) return notificarError('Adjunta un manual PDF o un instalador ZIP.', { titulo: 'Datos incompletos' });
    setSubiendoVersion(true);
    try {
      const formData = new FormData();
      formData.append('nombre', versionesModal.nombre || '');
      formData.append('version', nuevaVersion.version.trim());
      formData.append('descripcion', nuevaVersion.descripcion.trim() || versionesModal.descripcion || '');
      if (nuevaVersion.zip) formData.append('zip', nuevaVersion.zip);
      if (nuevaVersion.pdf) formData.append('pdf', nuevaVersion.pdf);
      const respuesta = await apiFetch(`/api/recursos/${versionesModal.id}/versiones`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo publicar la versión.');
      notificarExito(data.mensaje || 'Versión publicada.', { titulo: 'Versión publicada' });
      setNuevaVersion({ version: '', descripcion: versionesModal.descripcion || '', zip: null, pdf: null });
      await refrescarVersiones(versionesModal.id);
    } catch (error) { notificarError(error.message, { titulo: 'No se pudo publicar la versión' }); }
    finally { setSubiendoVersion(false); }
  };

  const activarVersion = async (version) => {
    if (!versionesModal) return;
    try {
      const respuesta = await apiFetch(`/api/recursos/${versionesModal.id}/versiones/${version.id}/activar`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo activar la versión.');
      notificarExito(data.mensaje, { titulo: 'Versión activa' });
      await refrescarVersiones(versionesModal.id);
    } catch (error) { notificarError(error.message, { titulo: 'No se pudo activar' }); }
  };

  const eliminarVersion = (version) => {
    if (!versionesModal) return;
    setConfirmacion({
      visible: true,
      titulo: `¿Eliminar versión ${version.version}?`,
      mensaje: 'Se eliminarán los archivos y el contenido indexado de esta versión. Las demás versiones no se verán afectadas.',
      onConfirm: async () => {
        setConfirmacion({ visible: false });
        try {
          const respuesta = await apiFetch(`/api/recursos/${versionesModal.id}/versiones/${version.id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await respuesta.json();
          if (!respuesta.ok) throw new Error(data.error || 'No se pudo eliminar la versión.');
          notificarExito(data.mensaje, { titulo: 'Versión eliminada' });
          await refrescarVersiones(versionesModal.id);
        } catch (error) { notificarError(error.message, { titulo: 'No se pudo eliminar la versión' }); }
      },
    });
  };

  if (cargando) return <OilLoader label="Cargando recursos autorizados" inline />;

  return <section>
    <span className="dashboard-eyebrow">Biblioteca compartida</span>
    <h1>Recursos</h1>
    <p>Software autorizado y su manual técnico aparecen juntos en una sola ficha.</p>
    <label className="library-search"><FiSearch aria-hidden="true" /><input value={busqueda} onChange={(event) => setBusqueda(event.target.value)} placeholder="Buscar por nombre, versión o archivo…" /></label>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 20, marginTop: 20 }}>
      {recursosFiltrados.length === 0 ? <p>{busqueda ? 'No hay recursos que coincidan con la búsqueda.' : 'No hay recursos disponibles.'}</p> : recursosFiltrados.map((recurso) => <article key={recurso.id} className="resource-card">
        {/* Título a la izquierda; a la derecha una columna con los iconos y la
            versión, alineada igual en todas las tarjetas. */}
        <div className="resource-card__encabezado">
          <h3 className="resource-card__titulo">{recurso.nombre}</h3>
          <div className="resource-card__meta">
            <span className="resource-card__tipos">
              {recurso.software && <FiBox aria-label="Software" title="Incluye software" />}
              {recurso.manual && <FiBookOpen aria-label="Manual" title="Incluye manual" />}
            </span>
            <span className="resource-card__version">{recurso.version ? `v${String(recurso.version).replace(/^v/i, '')}` : 'Sin versión'}</span>
          </div>
        </div>
        <p className="resource-card__descripcion">{recurso.descripcion || 'Sin descripción.'}</p>
        <p className="resource-card__autor">Subido por: {recurso.propietarioNombre || recurso.propietarioEmail || 'No registrado'}</p>
        <div className="resource-card__acciones">
          {recurso.software && <button type="button" className="resource-icon-button primary" onClick={() => descargar(recurso, 'software')} aria-label="Descargar software" title="Descargar software"><FiBox aria-hidden="true" /></button>}
          {recurso.manual && <button type="button" className="resource-icon-button" onClick={() => descargar(recurso, 'manual')} aria-label="Descargar manual" title="Descargar manual"><FiBookOpen aria-hidden="true" /></button>}
          {puedeEliminar(recurso) && <button type="button" className="resource-icon-button" onClick={() => abrirVersiones(recurso)} aria-label="Editar y versiones" title="Editar y versiones"><FiLayers aria-hidden="true" /></button>}
          {puedeEliminar(recurso) && <button type="button" className="resource-icon-button danger" onClick={() => eliminar(recurso)} aria-label="Eliminar recurso" title="Eliminar recurso"><FiTrash2 aria-hidden="true" /></button>}
        </div>
      </article>)}
    </div>

    {versionesModal && (
      <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: 16 }} onClick={() => setVersionesModal(null)}>
        <div style={{ background: 'var(--color-surface)', borderRadius: 16, padding: 0, maxWidth: 820, width: '100%', maxHeight: '90vh', overflow: 'auto', boxShadow: '0 24px 70px rgba(0,0,0,0.28)', border: '1px solid var(--color-border)' }} onClick={(e) => e.stopPropagation()}>
          <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', position: 'sticky', top: 0, background: 'var(--color-surface)', zIndex: 1 }}>
            <div>
              <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-text-main)' }}>{versionesModal.nombre}</div>
              <p style={{ color: 'var(--color-text-muted)', fontSize: 13, margin: '4px 0 0' }}>Edita la descripción, publica nuevas versiones y gestiona cuál está activa para la IA.</p>
            </div>
            <button type="button" onClick={() => setVersionesModal(null)} style={{ border: '1px solid var(--color-border-strong)', background: 'var(--color-surface)', borderRadius: 8, padding: '7px 12px', cursor: 'pointer', fontWeight: 600 }}>Cerrar</button>
          </div>

          <div style={{ padding: 24, display: 'grid', gap: 16 }}>
            {esAdministrador && (
              <div style={{ border: '1px solid var(--color-border)', borderRadius: 12, padding: 16, background: 'var(--color-surface-soft, rgba(148,163,184,0.04))' }}>
                <div style={{ fontWeight: 700, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text-main)' }}><FiEdit /> Descripción del recurso</div>
                <textarea rows={4} maxLength={1000} value={descripcionEditada} onChange={(e) => setDescripcionEditada(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 10, borderRadius: 8, border: '1px solid var(--color-border-strong)', background: 'var(--color-surface)', color: 'var(--color-text-main)', fontFamily: 'inherit', fontSize: 14, resize: 'vertical' }} />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, gap: 10 }}>
                  <small style={{ color: 'var(--color-text-muted)' }}>{descripcionEditada.length}/1000</small>
                  <button type="button" disabled={guardandoDescripcion || !descripcionEditada.trim()} onClick={guardarDescripcion} style={{ padding: '8px 16px', border: 'none', borderRadius: 8, background: '#DC2626', color: '#fff', cursor: guardandoDescripcion || !descripcionEditada.trim() ? 'not-allowed' : 'pointer', fontWeight: 700, fontSize: 13, opacity: guardandoDescripcion || !descripcionEditada.trim() ? 0.6 : 1 }}>{guardandoDescripcion ? 'Guardando…' : 'Guardar descripción'}</button>
                </div>
              </div>
            )}

            {esAdministrador && (
              <div style={{ border: '1px solid var(--color-border)', borderRadius: 12, padding: 16 }}>
                <div style={{ fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text-main)' }}><FiUploadCloud /> Publicar nueva versión</div>
                <p style={{ color: 'var(--color-text-muted)', fontSize: 13, margin: '0 0 12px' }}>Adjunta un nuevo manual o instalador. La versión publicada quedará activa y las anteriores aisladas.</p>
                <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
                  <label style={{ display: 'grid', gap: 4, fontSize: 13, color: 'var(--color-text-main)' }}>Versión
                    <input value={nuevaVersion.version} onChange={(e) => setNuevaVersion((a) => ({ ...a, version: e.target.value }))} placeholder="Ej. v2.0" style={{ padding: 9, borderRadius: 8, border: '1px solid var(--color-border-strong)', background: 'var(--color-surface)', color: 'var(--color-text-main)' }} />
                  </label>
                  <div style={{ display: 'grid', gap: 4, fontSize: 13, color: 'var(--color-text-main)' }}>
                    <span>Manual PDF</span>
                    <label className="version-file-picker">
                      <input type="file" accept=".pdf" onChange={(e) => {
                        const archivo = e.target.files?.[0] || null;
                        if (archivo && !archivo.name.toLowerCase().endsWith('.pdf')) {
                          notificarError('Solo se permite adjuntar archivos PDF.', { titulo: 'Archivo no permitido' });
                          e.target.value = '';
                          return;
                        }
                        setNuevaVersion((a) => ({ ...a, pdf: archivo }));
                      }} />
                      <span className="version-file-picker__btn"><FiUploadCloud aria-hidden="true" /> Seleccionar PDF</span>
                      <span className="version-file-picker__name">{nuevaVersion.pdf?.name || 'Ningún archivo seleccionado'}</span>
                    </label>
                  </div>
                  <div style={{ display: 'grid', gap: 4, fontSize: 13, color: 'var(--color-text-main)' }}>
                    <span>Instalador ZIP/RAR</span>
                    <label className="version-file-picker">
                      <input type="file" accept=".zip,.rar" onChange={(e) => {
                        const archivo = e.target.files?.[0] || null;
                        if (archivo && !/\.(zip|rar)$/i.test(archivo.name)) {
                          notificarError('Solo se permite adjuntar archivos ZIP o RAR.', { titulo: 'Archivo no permitido' });
                          e.target.value = '';
                          return;
                        }
                        setNuevaVersion((a) => ({ ...a, zip: archivo }));
                      }} />
                      <span className="version-file-picker__btn"><FiUploadCloud aria-hidden="true" /> Seleccionar archivo</span>
                      <span className="version-file-picker__name">{nuevaVersion.zip?.name || 'Ningún archivo seleccionado'}</span>
                    </label>
                  </div>
                </div>
                <label style={{ display: 'grid', gap: 4, fontSize: 13, marginTop: 10, color: 'var(--color-text-main)' }}>Descripción de esta versión (opcional)
                  <textarea rows={2} value={nuevaVersion.descripcion} onChange={(e) => setNuevaVersion((a) => ({ ...a, descripcion: e.target.value }))} style={{ padding: 9, borderRadius: 8, border: '1px solid var(--color-border-strong)', background: 'var(--color-surface)', color: 'var(--color-text-main)', resize: 'vertical' }} />
                </label>
                <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="button" className="profile-primary-button" disabled={subiendoVersion} onClick={subirNuevaVersion}>{subiendoVersion ? 'Publicando…' : 'Publicar versión'}</button>
                </div>
              </div>
            )}

            <div style={{ border: '1px solid var(--color-border)', borderRadius: 12, padding: 16 }}>
              <div style={{ fontWeight: 700, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text-main)' }}><FiLayers /> Historial de versiones</div>
              {cargandoVersiones ? <OilLoader label="Cargando versiones" inline /> : (
                <div style={{ display: 'grid', gap: 10 }}>
                  {versiones.map((version) => {
                    const activa = version.activo || version.id === versionesModal.versionActivaId;
                    return <div key={version.id} style={{ border: `1px solid ${activa ? 'rgba(37,99,235,0.35)' : 'var(--color-border)'}`, borderRadius: 10, padding: 12, background: activa ? 'rgba(37,99,235,0.04)' : 'transparent' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text-main)' }}>
                            {version.version || 'Sin versión'}
                            {activa && <span style={{ fontSize: 11, background: 'rgba(37,99,235,0.12)', color: 'var(--color-primary)', padding: '2px 8px', borderRadius: 999 }}>Activa</span>}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                            <span><FiClock style={{ verticalAlign: 'middle' }} /> {formatearFecha(version.fechaPublicacion)}</span>
                            {version.manual?.nombreArchivo && <span><FiBookOpen style={{ verticalAlign: 'middle' }} /> {version.manual.nombreArchivo}</span>}
                            {version.software?.nombreArchivo && <span><FiBox style={{ verticalAlign: 'middle' }} /> {version.software.nombreArchivo}</span>}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {!activa && <button type="button" className="resource-icon-button" onClick={() => activarVersion(version)} title="Activar esta versión" aria-label="Activar esta versión"><FiCheckCircle /></button>}
                          {!activa && <button type="button" className="resource-icon-button danger" onClick={() => eliminarVersion(version)} title="Eliminar versión"><FiTrash2 /></button>}
                        </div>
                      </div>
                    </div>;
                  })}
                  {!versiones.length && <p style={{ color: 'var(--color-text-muted)', margin: 0 }}>No hay versiones registradas.</p>}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    )}

    {confirmacion.visible && (
      <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 }} onClick={() => setConfirmacion({ visible: false })}>
        <div style={{ background: 'var(--color-surface)', borderRadius: 12, padding: '28px 32px', maxWidth: 420, width: '90%', boxShadow: '0 20px 60px rgba(0,0,0,0.3)', border: '1px solid var(--color-border)' }} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-text-main)', marginBottom: 8 }}>{confirmacion.titulo}</div>
          <p style={{ color: 'var(--color-text-muted)', fontSize: 14, lineHeight: 1.6, margin: 0, marginBottom: 24 }}>{confirmacion.mensaje}</p>
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setConfirmacion({ visible: false })} style={{ padding: '8px 18px', border: '1px solid var(--color-border-strong)', borderRadius: 6, background: 'var(--color-surface)', color: 'var(--color-text-soft)', cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>Cancelar</button>
            <button type="button" onClick={confirmacion.onConfirm} style={{ padding: '8px 18px', border: 'none', borderRadius: 6, background: '#DC2626', color: '#fff', cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>Sí, eliminar</button>
          </div>
        </div>
      </div>
    )}
  </section>;
}