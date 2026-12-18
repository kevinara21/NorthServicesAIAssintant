import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  FiBell,
  FiBookOpen,
  FiFolder,
  FiChevronRight,
  FiDownload,
  FiExternalLink,
  FiGlobe,
  FiHome,
  FiLogOut,
  FiMenu,
  FiSettings,
  FiUploadCloud,
  FiUser,
  FiUsers,
  FiX,
  FiTrash2,
  FiShield,
  FiInfo,
  FiActivity,
} from 'react-icons/fi';
import { FaRobot } from 'react-icons/fa';
import { LuCog, LuGauge, LuLightbulb, LuMegaphone, LuMonitorPlay, LuSatelliteDish } from 'react-icons/lu';
import { SiClaude, SiGoogledrive } from 'react-icons/si';
import { apiFetch } from '../services/api';
import ThemeToggle from './common/ThemeToggle';
import ContadorSesion from './common/ContadorSesion';
import AvisosAsistente, { guardarAvisosActivos, leerAvisosActivos } from './AvisosAsistente';
import useFotoPerfil from '../hooks/useFotoPerfil';

// Cada vista se descarga la primera vez que se abre: el panel inicial ya no
// arrastra el peso del chat, los paneles de administración y la papelera.
const Chatbot = lazy(() => import('../pages/Chatbot'));
const GestionUsuarios = lazy(() => import('../pages/GestionUsuarios'));
const GestionFacturacion = lazy(() => import('../pages/GestionFacturacion'));
const GestionConocimiento = lazy(() => import('../pages/GestionConocimiento'));
const SubirRecursos = lazy(() => import('./SubirRecursos'));
const Perfil = lazy(() => import('./Perfil'));
const Recursos = lazy(() => import('./Recursos'));
const Archivos = lazy(() => import('./Archivos'));
const MonitoreoPozos = lazy(() => import('./MonitoreoPozos'));
const Papelera = lazy(() => import('../pages/Papelera'));
const InformacionSistema = lazy(() => import('../pages/InformacionSistema'));
const GestionAuditoria = lazy(() => import('../pages/GestionAuditoria'));
const BuzonSugerencias = lazy(() => import('./BuzonSugerencias'));
const Anuncios = lazy(() => import('./Anuncios'));
const AnunciosInicio = lazy(() => import('./AnunciosInicio'));

const cargandoVista = <div className="dashboard-view-loading">Cargando…</div>;

const normalizarRol = (rol = '') =>
  rol.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export default function Dashboard({ usuario, token, onLogout, inicioSesion, onUsuarioActualizado, notificacionesVivas = [], onMarcarNotificacionesLeidas, onLimpiarNotificacionesVivas }) {
const [vistaActiva, setVistaActiva] = useState('inicio');
  // Permisos que resuelve el backend para este usuario. Starlink es un
  // módulo independiente (no una categoría de documentos) y se habilita
  // por rol desde el panel de administración.
  const [puedeUsarStarlink, setPuedeUsarStarlink] = useState(false);
  const [puedeUsarRecursos, setPuedeUsarRecursos] = useState(false);
  const [puedeUsarArchivos, setPuedeUsarArchivos] = useState(false);
  // Inventarios: activados hasta que el perfil diga lo contrario, igual que
  // su valor por defecto en el backend, para que los accesos no parpadeen.
  const [puedeVerInventarioMwd, setPuedeVerInventarioMwd] = useState(true);
  const [puedeVerInventarioMotores, setPuedeVerInventarioMotores] = useState(true);
  const [menuAbierto, setMenuAbierto] = useState(false);
  const [asistenteAbierto, setAsistenteAbierto] = useState(false);
  const [asistenteCargado, setAsistenteCargado] = useState(false);
  // Avisos periódicos de ayuda del asistente: preferencia por usuario.
  const [avisosAsistente, setAvisosAsistente] = useState(() => leerAvisosActivos(usuario?.uid));
  const [monitoreoAbierto, setMonitoreoAbierto] = useState(false);
  const [sugerenciaAbierta, setSugerenciaAbierta] = useState(false);
  const [notificacionesAbiertas, setNotificacionesAbiertas] = useState(false);
  const panelAsistenteRef = useRef(null);
  const botonAsistenteRef = useRef(null);
  const panelNotificacionesRef = useRef(null);
  const navRef = useRef(null);
  const ocultarNavTimerRef = useRef(null);

  const manejarScrollNav = () => {
    const nav = navRef.current;
    if (!nav) return;
    nav.classList.add('scrolling');
    if (ocultarNavTimerRef.current) clearTimeout(ocultarNavTimerRef.current);
    ocultarNavTimerRef.current = setTimeout(() => nav.classList.remove('scrolling'), 500);
  };
  const esAdministrador = normalizarRol(usuario?.rol) === 'administrador';
  const fotoPerfilUrl = useFotoPerfil(token, usuario?.fotoPerfilVersion);
  const nombreCompleto = [usuario?.nombre, usuario?.apellido].filter(Boolean).join(' ') || 'Usuario';
  const notificacionesSinLeer = notificacionesVivas.filter((n) => !n.leida).length;

  // Pide al backend los módulos que puede usar el usuario. Devuelve los
  // permisos para que "Ver cambios" sepa si ya puede abrir el módulo nuevo.
  const cargarPermisos = useCallback(async (esVigente = () => true) => {
    try {
      const res = await apiFetch('/api/perfil', { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      if (!data?.ok) return null;
      const permisos = {
        facturacion: esAdministrador || data.usuario?.puedeUsarStarlink === true,
        recursos: esAdministrador || data.usuario?.puedeUsarRecursos === true,
        archivos: esAdministrador || data.usuario?.puedeUsarArchivos === true,
      };
      if (esVigente()) {
        setPuedeUsarStarlink(permisos.facturacion);
        setPuedeUsarRecursos(permisos.recursos);
        setPuedeUsarArchivos(permisos.archivos);
        setPuedeVerInventarioMwd(esAdministrador || data.usuario?.puedeUsarInventarioMwd !== false);
        setPuedeVerInventarioMotores(esAdministrador || data.usuario?.puedeUsarInventarioMotores !== false);
      }
      return permisos;
    } catch {
      if (esVigente()) {
        setPuedeUsarStarlink(esAdministrador);
        setPuedeUsarRecursos(esAdministrador);
        setPuedeUsarArchivos(esAdministrador);
      }
      return null;
    }
  }, [token, esAdministrador]);

  useEffect(() => {
    if (!token) return undefined;
    let vigente = true;
    cargarPermisos(() => vigente);
    return () => { vigente = false; };
  }, [token, cargarPermisos]);

  // Cuando el Administrador cambia los permisos de un rol, el aviso llega en
  // vivo y el menú se actualiza solo con los módulos nuevos.
  const ultimoAvisoRol = useRef(notificacionesVivas.find((n) => n.tipo === 'rol_actualizado')?.id);
  useEffect(() => {
    const aviso = notificacionesVivas.find((n) => n.tipo === 'rol_actualizado');
    if (!aviso || aviso.id === ultimoAvisoRol.current) return;
    ultimoAvisoRol.current = aviso.id;
    cargarPermisos();
  }, [notificacionesVivas, cargarPermisos]);

  // Si el Administrador retira el acceso mientras el usuario está en una vista
  // que ya no puede usar, se vuelve al inicio.
  useEffect(() => {
    const sinAccesoRecursos = vistaActiva === 'recursos' && !puedeUsarRecursos && !esAdministrador;
    const sinAccesoPublicar = vistaActiva === 'publicar-recursos' && !esAdministrador;
    const sinAccesoStarlink = vistaActiva === 'facturacion' && !puedeUsarStarlink && !esAdministrador;
    const sinAccesoArchivos = (vistaActiva === 'archivos' || vistaActiva === 'papelera')
      && !puedeUsarArchivos
      && !esAdministrador;
    if (sinAccesoRecursos || sinAccesoPublicar || sinAccesoStarlink || sinAccesoArchivos) setVistaActiva('inicio');
  }, [vistaActiva, puedeUsarRecursos, puedeUsarStarlink, puedeUsarArchivos, esAdministrador]);

  useEffect(() => {
    setAvisosAsistente(leerAvisosActivos(usuario?.uid));
  }, [usuario?.uid]);

  const cambiarAvisosAsistente = (activos) => {
    setAvisosAsistente(activos);
    guardarAvisosActivos(usuario?.uid, activos);
  };

  const abrirAsistente = () => {
    setAsistenteAbierto(true);
    setAsistenteCargado(true);
  };

  const alternarAsistente = () => {
    const abriendo = !asistenteAbierto;
    setAsistenteAbierto(abriendo);
    if (abriendo) setAsistenteCargado(true);
  };

  useEffect(() => {
    if (!asistenteAbierto) return undefined;
    const manejarClickFuera = (evento) => {
      const dentroDelPanel = panelAsistenteRef.current?.contains(evento.target);
      const dentroDelBoton = botonAsistenteRef.current?.contains(evento.target);
      if (!dentroDelPanel && !dentroDelBoton) setAsistenteAbierto(false);
    };
    document.addEventListener('mousedown', manejarClickFuera);
    return () => document.removeEventListener('mousedown', manejarClickFuera);
  }, [asistenteAbierto]);

  useEffect(() => {
    if (!notificacionesAbiertas) return undefined;
    const manejarClickFuera = (evento) => {
      if (!panelNotificacionesRef.current?.contains(evento.target)) setNotificacionesAbiertas(false);
    };
    document.addEventListener('mousedown', manejarClickFuera);
    return () => document.removeEventListener('mousedown', manejarClickFuera);
  }, [notificacionesAbiertas]);

  const opcionesPrincipales = [
    { id: 'inicio', label: 'Inicio', icon: FiHome, desc: 'Resumen y accesos rápidos.' },
    { id: 'anuncios', label: 'Anuncios', icon: LuMegaphone, desc: 'Comunicados para todo el personal.' },
    ...(esAdministrador || puedeUsarRecursos
      ? [{ id: 'recursos', label: 'Recursos', icon: FiBookOpen, desc: 'Software y manuales corporativos.' }]
      : []),
    ...(esAdministrador || puedeUsarArchivos
      ? [
        { id: 'archivos', label: 'Archivos', icon: FiFolder, desc: 'Documentos de tus categorías.' },
        { id: 'papelera', label: 'Papelera', icon: FiTrash2, desc: 'Archivos eliminados para restaurar.' },
      ]
      : []),
    { id: 'perfil', label: 'Perfil', icon: FiUser, desc: 'Datos, contraseña y sesión.' },
    // No cambia de vista: abre la ventana del buzón anónimo (ver `accion`).
    { id: 'sugerir', label: 'Sugerir una mejora', icon: LuLightbulb, desc: 'Ideas anónimas para mejorar.', accion: () => setSugerenciaAbierta(true) },
    { id: 'informacion-sistema', label: 'Acerca de', icon: FiInfo, desc: 'Propósito, tecnologías y créditos.' },
  ];

  // Starlink se mantiene como módulo independiente y solo aparece si el
// backend autoriza el rol. El Administrador siempre lo tiene.
  const opcionesAdmin = [
    { id: 'publicar-recursos', label: 'Publicar recursos', icon: FiUploadCloud, desc: 'Sube software y manuales.' },
    { id: 'usuarios', label: 'Gestionar usuarios', icon: FiUsers, desc: 'Altas, roles y estado de cuentas.' },
    { id: 'conocimiento', label: 'Permisos por rol', icon: FiShield, desc: 'Categorías, módulos y accesos.' },
    ...(puedeUsarStarlink ? [{ id: 'facturacion', label: 'Starlink', icon: LuSatelliteDish, desc: 'Kits, pagos y credenciales.' }] : []),
    { id: 'auditoria', label: 'Auditoría', icon: FiActivity, desc: 'Consultas y descargas registradas.' },
  ];

  const accesosAdmin = [
    { id: 'publicar-recursos', label: 'Publicar recursos', icon: FiUploadCloud, desc: 'Sube software y manuales.' },
    { id: 'usuarios', label: 'Gestionar usuarios', icon: FiUsers, desc: 'Altas, roles y estado de cuentas.' },
    { id: 'conocimiento', label: 'Permisos por rol', icon: FiShield, desc: 'Categorías, módulos y accesos.' },
    ...(puedeUsarStarlink ? [{ id: 'facturacion', label: 'Gestionar Starlink', icon: LuSatelliteDish, desc: 'Kits, pagos y credenciales.' }] : []),
    { id: 'auditoria', label: 'Auditoría', icon: FiActivity, desc: 'Consultas y descargas registradas.' },
  ];

  // Módulos que un rol NO administrador puede gestionar cuando el
  // Administrador se los habilita en "Permisos por rol". Se muestran en
  // la sección "Administración" de la barra lateral, no en el menú general.
  const opcionesAdminRol = [

    ...(puedeUsarStarlink
      ? [{ id: 'facturacion', label: 'Gestionar Starlink', icon: LuSatelliteDish, desc: 'Kits, pagos y credenciales.' }]
      : []),
  ];

  const cambiarVista = (vista) => {
    setVistaActiva(vista);
    setMenuAbierto(false);
  };

  const renderVista = () => {
    switch (vistaActiva) {
      case 'recursos': return (esAdministrador || puedeUsarRecursos)
        ? <Recursos token={token} uid={usuario?.uid} esAdministrador={esAdministrador} />
        : <section><h1>Recursos</h1><p>Tu rol no tiene acceso al módulo de Software y Manuales. Comunícate con el administrador si necesitas habilitarlo.</p></section>;
      case 'archivos': return (esAdministrador || puedeUsarArchivos)
        ? <Archivos token={token} usuario={usuario} />
        : <section><h1>Archivos</h1><p>Tu rol no tiene categorías de documentos asignadas. Comunícate con el administrador si necesitas acceso.</p></section>;
      case 'publicar-recursos': return esAdministrador
        ? <SubirRecursos token={token} />
        : <section><h1>Publicar recursos</h1><p>Solo los administradores pueden publicar nuevos recursos de software y manuales.</p></section>;
      case 'usuarios': return <GestionUsuarios token={token} uid={usuario?.uid} />;
      case 'conocimiento': return <GestionConocimiento token={token} />;
      case 'auditoria': return esAdministrador
        ? <GestionAuditoria token={token} />
        : <section><h1>Auditoría</h1><p>Solo los administradores pueden consultar el registro de auditoría.</p></section>;
      case 'facturacion': return (esAdministrador || puedeUsarStarlink)
        ? <GestionFacturacion token={token} />
        : <section><h1>Starlink</h1><p>Tu rol no tiene acceso a este módulo. Comunícate con el administrador si necesitas habilitarlo.</p></section>;
      case 'papelera': return (esAdministrador || puedeUsarArchivos)
        ? <Papelera token={token} usuario={usuario} />
        : <section><h1>Papelera</h1><p>Tu rol no tiene categorías de documentos asignadas. Comunícate con el administrador si necesitas acceso.</p></section>;
      case 'perfil': return <Perfil usuario={usuario} token={token} onUsuarioActualizado={onUsuarioActualizado} fotoPerfilUrl={fotoPerfilUrl} />;
      case 'informacion-sistema': return <InformacionSistema />;
      case 'anuncios': return <Anuncios token={token} />;
      default:
        return (
          <section className="dashboard-home-layout">
            <div className="dashboard-home-main dashboard-welcome">
              <span className="dashboard-eyebrow">Menú principal</span>
              <h1>Bienvenid@, {usuario?.nombre || 'usuario'}</h1>
              <h3 className="dashboard-home-title">Tus herramientas</h3>
              <div className="dashboard-quick-links">
                {opcionesPrincipales.slice(1).map((opcion) => {
                  const { id, label, desc, icon: Icon } = opcion;
                  return (
                  <button type="button" key={id} onClick={() => abrirOpcion(opcion)}>
                    <span className="dashboard-quick-icon"><Icon aria-hidden="true" /></span>
                    <span className="dashboard-quick-text">
                      <strong>{label}</strong>
                      <small>{desc}</small>
                    </span>
                    <FiChevronRight aria-hidden="true" />
                  </button>
                  );
                })}
              </div>
              {(esAdministrador || opcionesAdminRol.length > 0) && (
                <div className="dashboard-admin">
                  <h3 className="dashboard-home-title">Administración</h3>
                  <div className="company-inventory-links">
                    {(esAdministrador ? accesosAdmin : opcionesAdminRol).map(({ id, label, desc, icon: Icon }) => (
                      <button type="button" className="company-inventory-link-button" key={id} onClick={() => cambiarVista(id)}>
                        <span className="dashboard-quick-icon"><Icon aria-hidden="true" /></span>
                        <span className="dashboard-quick-text">
                          <strong>{label}</strong>
                          <small>{desc}</small>
                        </span>
                        <FiChevronRight aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <aside className="company-pages">
              <span className="dashboard-eyebrow">Accesos de la empresa</span>
              {/* Toda la tarjeta lleva a la página oficial, igual que los
                  demás accesos (antes tenía un enlace "Página oficial" aparte). */}
              <a className="company-overview company-overview--enlace" href="https://northservices.com.pe/" target="_blank" rel="noreferrer">
                <span className="company-overview-icono"><FiGlobe aria-hidden="true" /></span>
                <span className="company-overview-contenido">
                  <span className="company-overview-cabecera">
                    <span className="company-overview-label">North Services &amp; Rental Tools</span>
                    <FiExternalLink aria-hidden="true" />
                  </span>
                  <p>Desde 2009, desarrollamos servicios de Perforación Direccional, SlickLine, Fluidos de Perforación, Cementación, Fractura y Acidificación para proyectos exigentes en la región.</p>
                </span>
              </a>
              <div className="company-inventory-links">
                {/* Enlace global: se muestra siempre, aunque el Administrador
                    haya deshabilitado Drive para el asistente. */}
                <a href="https://drive.google.com/drive/folders/1Bdm_qnQ_ccSnL2MRTFfJHoPnwHju5DYd?usp=sharing" target="_blank" rel="noreferrer">
                  <span className="acceso-icono"><SiGoogledrive aria-hidden="true" /></span>
                  <span className="acceso-texto">
                    <strong>Drive compartido</strong>
                    <small>Acceso a la carpeta compartida de recursos de la empresa</small>
                  </span>
                  <FiExternalLink aria-hidden="true" />
                </a>
                {/* Claude (cuenta Team de la empresa): para preguntas que
                    exigen análisis, que el asistente no hace. Son los mismos
                    enlaces que ofrece el chat en esas consultas. */}
                <div className="acceso-claude">
                  <span className="acceso-icono"><SiClaude aria-hidden="true" /></span>
                  <span className="acceso-texto">
                    <strong>Claude</strong>
                    <small>Para análisis avanzados de información, interpretación de datos, elaboración de informes y revisión de documentos técnicos e imágenes. Utiliza la cuenta Team de la empresa.</small>
                    <span className="acceso-claude__enlaces">
                      <a href="https://claude.ai/new" target="_blank" rel="noreferrer">
                        <FiExternalLink aria-hidden="true" /> Abrir en el navegador
                      </a>
                      <a href="https://claude.ai/redirect/claude_com.v1.480bfc24-a60c-4332-ac60-9d508ea4efdc/api/desktop/win32/x64/setup/latest/redirect" target="_blank" rel="noreferrer">
                        <FiDownload aria-hidden="true" /> Descargar
                      </a>
                    </span>
                  </span>
                </div>
                {puedeVerInventarioMwd && (
                <a href="https://northservices.com.pe/inventorymwd/" target="_blank" rel="noreferrer">
                  <span className="acceso-icono"><LuGauge aria-hidden="true" /></span>
                  <span className="acceso-texto">
                    <strong>Inventario MWD / LWD</strong>
                    <small>Herramientas de medición y registro durante la perforación</small>
                  </span>
                  <FiExternalLink aria-hidden="true" />
                </a>
                )}
                {puedeVerInventarioMotores && (
                <a href="https://northservices.com.pe/inventorymotors/" target="_blank" rel="noreferrer">
                  <span className="acceso-icono"><LuCog aria-hidden="true" /></span>
                  <span className="acceso-texto">
                    <strong>Inventario Motores</strong>
                    <small>Equipos, motores y componentes disponibles</small>
                  </span>
                  <FiExternalLink aria-hidden="true" />
                </a>
                )}
                <button type="button" className="company-inventory-link-button" onClick={() => setMonitoreoAbierto(true)}>
                  <span className="acceso-icono"><LuMonitorPlay aria-hidden="true" /></span>
                  <span className="acceso-texto">
                    <strong>Monitoreo de pozos</strong>
                    <small>Monitoreo remoto en vivo - enlaces compartidos</small>
                  </span>
                  <FiChevronRight aria-hidden="true" />
                </button>
              </div>
            </aside>
          </section>
        );
    }
  };

  // Una opción con `accion` (p. ej. Sugerir una mejora) abre una ventana en
  // lugar de cambiar de vista.
  const abrirOpcion = ({ id, accion }) => {
    if (accion) {
      accion();
      setMenuAbierto(false);
      return;
    }
    cambiarVista(id);
  };

  const renderOpciones = (opciones) => opciones.map((opcion) => {
    const { id, label, icon: Icon } = opcion;
    return (
    <button
      type="button"
      key={id}
      className={`dashboard-nav-item ${vistaActiva === id ? 'active' : ''}`}
      onClick={() => abrirOpcion(opcion)}
    >
      <Icon aria-hidden="true" />
      <span>{label}</span>
    </button>
    );
  });

  return (
    <div className="dashboard-shell">
      <button
        type="button"
        className="dashboard-menu-toggle"
        aria-label={menuAbierto ? 'Cerrar menú' : 'Abrir menú'}
        onClick={() => setMenuAbierto((abierto) => !abierto)}
      >
        {menuAbierto ? <FiX aria-hidden="true" /> : <FiMenu aria-hidden="true" />}
      </button>

      {menuAbierto && <button type="button" className="dashboard-backdrop" aria-label="Cerrar menú" onClick={() => setMenuAbierto(false)} />}

      <aside className={`dashboard-sidebar ${menuAbierto ? 'open' : ''}`}>
        <div className="dashboard-brand">
          <img src="/NorthServices.svg" alt="North Services" />
        </div>

        <div className="dashboard-user">
          <strong>{nombreCompleto}</strong>
          <span className="dashboard-role"><FiSettings aria-hidden="true" /> {esAdministrador ? 'Administrador' : (usuario?.rol || 'Usuario')}</span>
        </div>

        <nav className="dashboard-nav" ref={navRef} onScroll={manejarScrollNav} aria-label="Navegación principal">
          <span className="dashboard-nav-title">General</span>
          {renderOpciones(opcionesPrincipales)}

          {(esAdministrador || opcionesAdminRol.length > 0) && (
            <>
              <span className="dashboard-nav-title dashboard-nav-title-admin">Administración</span>
              {renderOpciones(esAdministrador ? opcionesAdmin : opcionesAdminRol)}
            </>
          )}
        </nav>

        <div className="dashboard-sidebar-footer">
          <button type="button" className="dashboard-logout" onClick={onLogout}>
            <FiLogOut aria-hidden="true" />
            <span>Cerrar Sesión - <ContadorSesion inicioSesion={inicioSesion} /> min</span>
          </button>
        </div>
      </aside>

      <main className="dashboard-content">
        <header className="dashboard-topbar">
          <div>
            <span className="dashboard-section-label">North Services AI Assistant</span>
          </div>
          <div className="dashboard-topbar-user">
            <ThemeToggle className="theme-toggle--topbar" />
            <div className="dashboard-notificaciones" ref={panelNotificacionesRef}>
              <button
                type="button"
                className="dashboard-notificaciones__btn"
                aria-label="Notificaciones"
                aria-expanded={notificacionesAbiertas}
                onClick={() => {
                  const abrir = !notificacionesAbiertas;
                  setNotificacionesAbiertas(abrir);
                  if (abrir) onMarcarNotificacionesLeidas?.();
                }}
              >
                <FiBell aria-hidden="true" />
                {notificacionesSinLeer > 0 && <span className="dashboard-notificaciones__badge">{notificacionesSinLeer > 9 ? '9+' : notificacionesSinLeer}</span>}
              </button>
              {notificacionesAbiertas && (
                <div className="dashboard-notificaciones__panel" role="dialog" aria-label="Notificaciones en vivo">
                  <div className="dashboard-notificaciones__header">
                    <strong>Notificaciones</strong>
                    {notificacionesVivas.length > 0 && (
                      <button type="button" className="dashboard-notificaciones__clear" onClick={() => onLimpiarNotificacionesVivas?.()}>Limpiar</button>
                    )}
                  </div>
                  <div className="dashboard-notificaciones__list">
                    {notificacionesVivas.length === 0 ? (
                      <p className="dashboard-notificaciones__empty">No hay notificaciones recientes.</p>
                    ) : notificacionesVivas.map((n) => (
                      <div key={n.id} className={`dashboard-notificaciones__item${n.leida ? '' : ' unread'}`}>
                        <p>{n.mensaje}</p>
                        <small>{new Date(n.fecha).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })}</small>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <span>{usuario?.email || 'Sesión activa'}</span>
            <button
              type="button"
              className={`dashboard-avatar${fotoPerfilUrl ? ' dashboard-avatar--foto' : ''}`}
              onClick={() => setVistaActiva('perfil')}
              title="Mi perfil"
              aria-label="Abrir mi perfil"
            >
              {fotoPerfilUrl
                ? <img src={fotoPerfilUrl} alt="" />
                : (usuario?.nombre || 'U').charAt(0).toUpperCase()}
            </button>
          </div>
        </header>
        <div className="dashboard-view">
          {/* La clave reinicia la animación de entrada en cada cambio de sección. */}
          <div className="vista-entrada" key={vistaActiva}>
            <Suspense fallback={cargandoVista}>{renderVista()}</Suspense>
          </div>
        </div>
      </main>

      {sugerenciaAbierta && (
        <Suspense fallback={null}>
          <BuzonSugerencias
            token={token}
            uid={usuario?.uid}
            onCerrar={() => setSugerenciaAbierta(false)}
            permisos={{ archivos: esAdministrador || puedeUsarArchivos, recursos: esAdministrador || puedeUsarRecursos, starlink: esAdministrador || puedeUsarStarlink }}
          />
        </Suspense>
      )}

      {monitoreoAbierto && (
        <Suspense fallback={null}>
          <MonitoreoPozos token={token} usuario={usuario} onCerrar={() => setMonitoreoAbierto(false)} />
        </Suspense>
      )}

      <section className={`floating-ai-panel ${asistenteAbierto ? '' : 'closed'}`} aria-label="Asistente Virtual IA" aria-hidden={!asistenteAbierto} ref={panelAsistenteRef}>
          <header className="floating-ai-header">
            <div>
              <strong>Asistente Virtual IA</strong>
            </div>
          </header>
          <div className="floating-ai-content">
              {asistenteCargado && (
                <Suspense fallback={<div className="dashboard-view-loading">Cargando asistente…</div>}>
                  <Chatbot
                    token={token}
                    uid={usuario?.uid}
                    nombreUsuario={nombreCompleto}
                    abierto={asistenteAbierto}
                    avisosActivos={avisosAsistente}
                    onCambiarAvisos={cambiarAvisosAsistente}
                  />
                </Suspense>
              )}
          </div>
        </section>

      {/* Anuncios vigentes: lo primero que se ve al iniciar sesión. */}
      <Suspense fallback={null}>
        <AnunciosInicio token={token} uid={usuario?.uid} inicioSesion={inicioSesion} onVerTodos={() => cambiarVista('anuncios')} />
      </Suspense>

      <AvisosAsistente
        uid={usuario?.uid}
        nombre={usuario?.nombre}
        activo={avisosAsistente}
        asistenteAbierto={asistenteAbierto}
        puedeUsarManuales={puedeUsarRecursos || puedeUsarArchivos}
        onAbrirAsistente={abrirAsistente}
        onDesactivar={() => cambiarAvisosAsistente(false)}
      />

      <button
        type="button"
        ref={botonAsistenteRef}
        className={`floating-ai-button ${asistenteAbierto ? 'active' : ''}`}
        aria-label={asistenteAbierto ? 'Cerrar asistente virtual' : 'Abrir asistente virtual'}
        onClick={alternarAsistente}
      >
        {asistenteAbierto ? <FiX aria-hidden="true" /> : <FaRobot aria-hidden="true" />}
        <span>{asistenteAbierto ? 'Cerrar' : 'IA'}</span>
      </button>
    </div>
  );
}
