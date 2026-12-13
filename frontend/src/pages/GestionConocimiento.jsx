import { useCallback, useEffect, useRef, useState } from 'react';
import { FiAlertTriangle, FiCheck, FiCheckCircle, FiDatabase, FiEdit2, FiRefreshCw, FiShield, FiTrash2, FiX } from 'react-icons/fi';
import { apiFetch, API_URL } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import OilLoader from '../components/common/OilLoader';

async function leerRespuestaInventario(respuesta) {
  const contentType = respuesta.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error(
      `La ruta de inventarios devolvió HTML en vez de JSON (HTTP ${respuesta.status}). ` +
      'Abre el frontend local en http://localhost:5173 y confirma que el backend esté ejecutándose en el puerto 8000. ' +
      'Si abriste el sitio publicado, su servidor aún no tiene conectada esta API.'
    );
  }
  return respuesta.json();
}

// ============================================================
// GESTIÓN DE CONOCIMIENTO Y PERMISOS RAG
// ============================================================
//
// Panel del Administrador para:
//   - ver qué categorías puede consultar cada rol;
//   - decidir qué roles entran al módulo de Starlink;
//   - eliminar roles que ya no estén asignados a ningún usuario.
//
// Las categorías se crean al subir un archivo desde Archivos, y desde aquí se
// les puede corregir el nombre, la descripción y la colección.
//
// Google Drive no se asigna por rol: tiene un interruptor global que aplica a
// todos los usuarios a la vez.
// ============================================================

export default function GestionConocimiento({ token }) {
  const [categorias, setCategorias] = useState([]);
  const [roles, setRoles] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [guardandoRol, setGuardandoRol] = useState(null);
  const [borrador, setBorrador] = useState({});
  const [modalAbierto, setModalAbierto] = useState(false);
  const [editando, setEditando] = useState(null);
  const [guardandoEdicion, setGuardandoEdicion] = useState(false);
  const [guardandoEstado, setGuardandoEstado] = useState(null);
  const [borrandoCategoria, setBorrandoCategoria] = useState(false);
  const [pendienteDeBorrar, setPendienteDeBorrar] = useState(null);
  const [rolPorEliminar, setRolPorEliminar] = useState(null);
  const [rolMigrarA, setRolMigrarA] = useState('');
  const [eliminandoRol, setEliminandoRol] = useState(null);
  // Actualización de la información de la página web de la empresa. El rastreo
  // corre en el backend y aquí solo se muestra el avance.
  const [estadoWeb, setEstadoWeb] = useState(null);
  const [actualizandoWeb, setActualizandoWeb] = useState(false);
  const [avisoWeb, setAvisoWeb] = useState(null);
  const [estadosInventarios, setEstadosInventarios] = useState({});
  const [cargandoInventarios, setCargandoInventarios] = useState(true);
  const [errorInventarios, setErrorInventarios] = useState('');
  const [iniciandoInventario, setIniciandoInventario] = useState(null);
  const solicitudSyncEnCurso = useRef(false);
  // Interruptor global de Google Drive (aplica a todos los usuarios).
  const [driveHabilitado, setDriveHabilitado] = useState(null);
  const [guardandoDrive, setGuardandoDrive] = useState(false);
  // Interruptor de la web de la empresa como fuente del asistente.
  const [guardandoWeb, setGuardandoWeb] = useState(false);
  const { notificarExito, notificarError } = useNotification();

  const cabeceras = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const normalizarClaveLocal = (valor) => String(valor || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // El modal solo edita: las categorías se crean al subir un archivo desde
  // Archivos, y su nombre se puede corregir en cualquier momento desde aquí.
  const formulario = editando;
  const setFormulario = setEditando;

  const cargar = useCallback(async () => {
    try {
      setCargando(true);
      const respuesta = await apiFetch('/api/admin/rag/permisos', { headers: { Authorization: `Bearer ${token}` } });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo cargar la configuración.');
      setCategorias(data.categorias || []);
      setRoles(data.roles || []);

      // Copia de trabajo para poder editar sin pisar el guardado.
      const inicial = {};
      (data.roles || []).forEach((item) => {
        inicial[item.clave] = {
          categorias: [...(item.categorias || [])],
          modulos: {
            starlink: item.modulos?.starlink === true,
            software_y_manuales: item.modulos?.software_y_manuales === true,
          },
        };
      });
      setBorrador(inicial);
    } catch (error) {
      notificarError(error.message, { titulo: 'Error al cargar' });
    } finally {
      setCargando(false);
    }
  }, [token]);

  useEffect(() => { cargar(); }, [cargar]);

  // ---------------------------------------------------------------------------
  // Información de la página web de la empresa
  // ---------------------------------------------------------------------------
  // Vuelve a leer northservices.com.pe y la guarda en su propia colección
  // ('conocimientos_pagina'). El rastreo se ejecuta en el backend; aquí se
  // consulta el estado hasta que termina.
  const consultarEstadoWeb = useCallback(async () => {
    try {
      const respuesta = await fetch(`${API_URL}/api/admin/web-empresa/estado`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!respuesta.ok) return null;
      const datos = await respuesta.json();
      setEstadoWeb(datos);
      return datos;
    } catch {
      return null;
    }
  }, [token]);

  const sondearEstadoWeb = useCallback(async (intentos = 0) => {
    const datos = await consultarEstadoWeb();
    const sigue = datos?.actualizando === true;

    if (sigue && intentos < 40) {
      window.setTimeout(() => sondearEstadoWeb(intentos + 1), 2500);
      return;
    }

    setActualizandoWeb(false);
    if (!sigue) {
      setAvisoWeb({ tipo: 'exito', texto: 'Información de la página actualizada correctamente.' });
      window.setTimeout(() => setAvisoWeb(null), 6000);
    }
  }, [consultarEstadoWeb]);

  const actualizarPaginaWeb = async () => {
    if (actualizandoWeb) return;
    setActualizandoWeb(true);
    setAvisoWeb(null);

    try {
      const respuesta = await fetch(`${API_URL}/api/admin/web-empresa/actualizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) throw new Error(datos.error || 'No se pudo iniciar la actualización.');

      setAvisoWeb({ tipo: 'info', texto: datos.mensaje || 'Actualizando la información de la página…' });
      sondearEstadoWeb();
    } catch (error) {
      setActualizandoWeb(false);
      setAvisoWeb({ tipo: 'error', texto: error.message });
      window.setTimeout(() => setAvisoWeb(null), 8000);
    }
  };

  useEffect(() => {
    if (!token) return;
    // Si el panel se reabre mientras el backend sigue indexando, se retoma el
    // sondeo en lugar de mostrar el botón como si ya hubiera terminado.
    consultarEstadoWeb().then((datos) => {
      if (datos?.actualizando) {
        setActualizandoWeb(true);
        sondearEstadoWeb();
      }
    });
  }, [consultarEstadoWeb, sondearEstadoWeb, token]);

  const consultarEstadoInventarios = useCallback(async () => {
    if (!token) return null;
    try {
      const respuesta = await apiFetch('/api/admin/sync/inventarios/estado', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const datos = await leerRespuestaInventario(respuesta);
      if (!respuesta.ok) throw new Error(datos.error || 'No se pudo cargar el estado de los inventarios.');
      setEstadosInventarios(datos.inventarios || {});
      setErrorInventarios('');
      return datos.inventarios || {};
    } catch (error) {
      setErrorInventarios(error.message);
      return null;
    } finally {
      setCargandoInventarios(false);
    }
  }, [token]);

  useEffect(() => {
    consultarEstadoInventarios();
  }, [consultarEstadoInventarios]);

  useEffect(() => {
    if (!token) return;
    apiFetch('/api/config/drive', { headers: { Authorization: `Bearer ${token}` } })
      .then((respuesta) => (respuesta.ok ? respuesta.json() : null))
      .then((datos) => { if (datos) setDriveHabilitado(datos.habilitado !== false); })
      .catch(() => {});
  }, [token]);

  const alternarDrive = async () => {
    if (guardandoDrive || driveHabilitado === null) return;
    const nuevoValor = !driveHabilitado;
    setGuardandoDrive(true);
    try {
      const respuesta = await apiFetch('/api/admin/drive', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ habilitado: nuevoValor }),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) throw new Error(datos.error || 'No se pudo cambiar Google Drive.');
      setDriveHabilitado(datos.habilitado);
      notificarExito(datos.habilitado
        ? 'Google Drive habilitado para todos los usuarios.'
        : 'Google Drive deshabilitado para todos los usuarios.');
    } catch (error) {
      notificarError(error.message);
    } finally {
      setGuardandoDrive(false);
    }
  };

  const webHabilitada = estadoWeb ? estadoWeb.habilitada !== false : null;

  const alternarWeb = async () => {
    if (guardandoWeb || webHabilitada === null) return;
    const nuevoValor = !webHabilitada;
    setGuardandoWeb(true);
    try {
      const respuesta = await apiFetch('/api/admin/web-empresa', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ habilitado: nuevoValor }),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) throw new Error(datos.error || 'No se pudo cambiar la página web.');
      setEstadoWeb((actual) => ({ ...(actual || {}), habilitada: datos.habilitado }));
      notificarExito(datos.habilitado
        ? 'El asistente vuelve a consultar la página web para todos los usuarios.'
        : 'El asistente dejó de consultar la página web. Los enlaces siguen visibles.');
    } catch (error) {
      notificarError(error.message);
    } finally {
      setGuardandoWeb(false);
    }
  };

  useEffect(() => {
    const enCurso = Object.values(estadosInventarios)
      .some((estado) => estado.estado === 'sincronizando');
    if (!enCurso) return undefined;
    const intervalo = window.setInterval(consultarEstadoInventarios, 2000);
    return () => window.clearInterval(intervalo);
  }, [consultarEstadoInventarios, estadosInventarios]);

  const sincronizarInventario = async (tipo) => {
    const existeSincronizacionActiva = Object.values(estadosInventarios)
      .some((estado) => estado.estado === 'sincronizando');
    if (solicitudSyncEnCurso.current || existeSincronizacionActiva) return;

    solicitudSyncEnCurso.current = true;
    setIniciandoInventario(tipo);
    setErrorInventarios('');
    try {
      const ruta = tipo === 'mwd'
        ? '/api/admin/sync/inventario-mwd'
        : '/api/admin/sync/inventario-motores';
      const respuesta = await apiFetch(ruta, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const datos = await leerRespuestaInventario(respuesta);
      if (!respuesta.ok) throw new Error(datos.error || 'No se pudo iniciar la sincronización.');
      if (datos.estado) {
        setEstadosInventarios((actual) => ({
          ...actual,
          [tipo]: {
            ...actual[tipo],
            ...datos.estado,
            estado: 'sincronizando',
          },
        }));
      }
      await consultarEstadoInventarios();
    } catch (error) {
      setErrorInventarios(error.message);
      await consultarEstadoInventarios();
    } finally {
      solicitudSyncEnCurso.current = false;
      setIniciandoInventario(null);
    }
  };

  const alternarCategoria = (rol, categoriaId) => {
    setBorrador((actual) => {
      const categoriasActuales = actual[rol]?.categorias || [];
      return {
        ...actual,
        [rol]: {
          ...actual[rol],
          categorias: categoriasActuales.includes(categoriaId)
            ? categoriasActuales.filter((valor) => valor !== categoriaId)
            : [...categoriasActuales, categoriaId],
        },
      };
    });
  };

  const alternarStarlink = (rol) => {
    setBorrador((actual) => ({
      ...actual,
      [rol]: {
        ...actual[rol],
        modulos: {
          ...actual[rol]?.modulos,
          starlink: !(actual[rol]?.modulos?.starlink === true),
        },
      },
    }));
  };

  const alternarSoftwareYManuales = (rol) => {
    setBorrador((actual) => ({
      ...actual,
      [rol]: {
        ...actual[rol],
        modulos: {
          ...actual[rol]?.modulos,
          software_y_manuales: !(actual[rol]?.modulos?.software_y_manuales === true),
        },
      },
    }));
  };

  // Tras guardar se sincroniza únicamente el bloque del rol affected con lo
  // que el backend devolvió. No se recarga toda la matriz, así el panel no
  // vuelve al loader ni se repositiona el scroll.
  const sincronizarRol = (clave, permisos) => {
    const categoriasGuardadas = [...(permisos?.categorias || [])];
    const modulosGuardados = {
      starlink: permisos?.modulos?.starlink === true,
      software_y_manuales: permisos?.modulos?.software_y_manuales === true,
    };

    setBorrador((actual) => ({
      ...actual,
      [clave]: { categorias: categoriasGuardadas, modulos: modulosGuardados },
    }));
    setRoles((lista) =>
      lista.map((rol) =>
        rol.clave === clave
          ? { ...rol, categorias: categoriasGuardadas, modulos: modulosGuardados, configurado: true }
          : rol
      )
    );
  };

  const guardarRol = async (rol) => {
    const configuracion = borrador[rol.clave];
    if (!configuracion) return;
    setGuardandoRol(rol.clave);
    try {
      // Solo se envían las categorías que el panel conoce. Así una sesión
      // que quedó abierta antes de que una categoría pasara a estar
      // administrada por el sistema no intenta volver a guardarla.
      const conocidas = new Set(categorias.map((categoria) => categoria.id));
      const respuesta = await apiFetch(`/api/admin/rag/permisos/${encodeURIComponent(rol.clave)}`, {
        method: 'PUT',
        headers: cabeceras,
        body: JSON.stringify({
          ...configuracion,
          categorias: (configuracion.categorias || []).filter((id) => conocidas.has(id)),
        }),
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo guardar.');
      sincronizarRol(rol.clave, data.permisos);
      notificarExito(data.mensaje || 'Permisos actualizados.', { titulo: 'Permisos guardados' });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo guardar' });
    } finally {
      setGuardandoRol(null);
    }
  };

  const confirmarEliminacionRol = async () => {
    if (!rolPorEliminar) return;
    const usuarios = Number(rolPorEliminar.usuarios || 0);
    if (usuarios > 0 && !rolMigrarA) {
      notificarError('Selecciona un rol destino para migrar los usuarios antes de eliminar.', { titulo: 'Migración requerida' });
      return;
    }

    setEliminandoRol(rolPorEliminar.clave);
    try {
      // Se envía el nombre visible para que los mensajes de error del backend
      // sean legibles; la clave normalizada sigue usándose para el estado local.
      const respuesta = await apiFetch(`/api/admin/rag/permisos/${encodeURIComponent(rolPorEliminar.rol)}`, {
        method: 'DELETE',
        headers: cabeceras,
        body: JSON.stringify(usuarios > 0 ? { migrarA: rolMigrarA } : {}),
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo eliminar el rol.');

      const migrados = Number(data.migrados || 0);
      const destinoClave = normalizarClaveLocal(data.migrarA || rolMigrarA);
      setRoles((lista) => lista
        .filter((rol) => rol.clave !== rolPorEliminar.clave)
        .map((rol) => (
          destinoClave && rol.clave === destinoClave
            ? { ...rol, usuarios: Number(rol.usuarios || 0) + migrados }
            : rol
        )));
      setBorrador((actual) => {
        const copia = { ...actual };
        delete copia[rolPorEliminar.clave];
        return copia;
      });
      setRolPorEliminar(null);
      setRolMigrarA('');
      notificarExito(data.mensaje || 'Rol eliminado.', { titulo: 'Rol eliminado' });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo eliminar el rol' });
    } finally {
      setEliminandoRol(null);
    }
  };

const alternarActiva = async (categoria) => {
    setGuardandoEstado(categoria.id);
    try {
      const respuesta = await apiFetch(`/api/admin/rag/categorias/${encodeURIComponent(categoria.id)}`, {
        method: 'PUT',
        headers: cabeceras,
        body: JSON.stringify({ activa: !categoria.activa }),
      });
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo actualizar la categoría.');

      // Solo se refresca esa fila; el resto del panel no se toca. El conteo de
      // archivos puede haber cambiado (al vaciarse una papelera), así que se
      // toma el que devuelve el backend.
      const activa = !categoria.activa;
      const documentoActualizado = data.categoria || { activa };
      setCategorias((lista) =>
        lista.map((item) => (item.id === categoria.id ? { ...item, ...documentoActualizado } : item))
      );

      // El backend explica cuántos archivos fueron a la papelera o volvieron
      // desde ella; ese detalle es lo que el Administrador necesita ver.
      const [detalle] = data.avisos || [];
      notificarExito(detalle || `"${categoria.nombre}" quedó ${activa ? 'activada' : 'desactivada'}.`, {
        titulo: activa ? 'Categoría activada' : 'Categoría desactivada',
      });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo actualizar' });
    } finally { setGuardandoEstado(null); }
  };

  const abrirEdicion = (categoria) => {
    setEditando({
      id: categoria.id,
      nombre: categoria.nombre || '',
      descripcion: categoria.descripcion || '',
      // Se conserva el conteo que trajo la matriz para poder decir cuántos
      // archivos se borrarían sin tener que volver a preguntar al backend.
      documentos: categoria.documentos || { visibles: 0, enPapelera: 0, total: 0 },
    });
    setPendienteDeBorrar(null);
    setModalAbierto(true);
  };

  const cerrarModal = () => {
    setModalAbierto(false);
    setEditando(null);
    setPendienteDeBorrar(null);
  };

  const guardarEdicion = async () => {
    if (!editando?.nombre?.trim()) return;
    setGuardandoEdicion(true);
    try {
      const respuesta = await apiFetch(
        `/api/admin/rag/categorias/${encodeURIComponent(editando.id)}`,
        {
          method: 'PUT',
          headers: cabeceras,
          // Solo el nombre y la descripción: la colección de vectores es un
          // detalle interno que se deriva del nombre y no se edita a mano.
          body: JSON.stringify({
            nombre: editando.nombre,
            descripcion: editando.descripcion,
          }),
        }
      );
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo guardar la categoría.');

      notificarExito(data.mensaje, { titulo: 'Categoría guardada' });
      cerrarModal();
      await cargar();
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo guardar' });
    } finally {
      setGuardandoEdicion(false);
    }
  };

  // Elimina la categoría con todos sus archivos. El backend también la quita
  // de los permisos de todos los roles, así que al terminar solo se recarga
  // el panel para que desaparezca de la matriz.
  const confirmarBorrado = async (aPapelera) => {
    if (!editando?.id) return;
    setBorrandoCategoria(true);
    try {
      const destino = aPapelera ? '?papelera=true' : '';
      const respuesta = await apiFetch(
        `/api/admin/rag/categorias/${encodeURIComponent(editando.id)}${destino}`,
        { method: 'DELETE', headers: cabeceras }
      );
      const data = await respuesta.json();
      if (!respuesta.ok) throw new Error(data.error || 'No se pudo eliminar la categoría.');

      notificarExito(data.mensaje, { titulo: 'Categoría eliminada' });
      cerrarModal();
      await cargar();
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo eliminar' });
    } finally {
      setBorrandoCategoria(false);
      setPendienteDeBorrar(null);
    }
  };

  // Archivos reales que tiene la categoría, no los fragmentos en que se
  // dividen al indexarse. El backend envía el conteo para poder nombrar una
  // cifra correcta en lugar de decir "todos".
  const totalDocumentos = editando?.documentos?.total ?? 0;

  const hayCambios = (rol) => {
    const original = roles.find((item) => item.clave === rol.clave);
    const actual = borrador[rol.clave];
    if (!original || !actual) return false;
    const antes = [...(original.categorias || [])].sort().join('|');
    const despues = [...actual.categorias].sort().join('|');
    return antes !== despues ||
      (original.modulos?.starlink === true) !== (actual.modulos?.starlink === true) ||
      (original.modulos?.software_y_manuales === true) !== (actual.modulos?.software_y_manuales === true);
  };

  if (cargando) return <OilLoader label="Cargando configuración de conocimiento" inline />;

  return (
    <div className="panel-conocimiento">
      <h2 className="panel-conocimiento__titulo">Conocimiento y permisos por rol</h2>
      <p className="panel-conocimiento__intro">
        Decide qué fuentes de conocimiento puede consultar cada rol.
        El Administrador tiene acceso total a todas las categorías.
        Google Drive y la página web no se restringen por rol: se habilitan o deshabilitan para todos los usuarios a la vez.
        Deshabilitarlos solo evita que el asistente los consulte; los enlaces siguen visibles.
      </p>

      <section className="web-pagina">
        <div className="web-pagina__texto">
          <strong className="web-pagina__titulo">Google Drive (reportes de operaciones)</strong>
          <small className="web-pagina__detalle">
            {driveHabilitado === false
              ? 'Deshabilitado: el asistente no consulta Drive. El enlace a la carpeta compartida sigue visible para todos.'
              : 'Habilitado: el asistente consulta los reportes de Drive cuando la pregunta trata de reportes, para todos los usuarios.'}
          </small>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={driveHabilitado === true}
          aria-label={`Google Drive: ${driveHabilitado ? 'habilitado' : 'deshabilitado'}`}
          onClick={alternarDrive}
          disabled={guardandoDrive || driveHabilitado === null}
          className={`interruptor ${driveHabilitado ? 'interruptor--on' : 'interruptor--off'}`}
        >
          <span className="interruptor__palanca" />
          <span className="interruptor__texto">
            {driveHabilitado === null ? '…' : driveHabilitado ? 'Habilitado' : 'Deshabilitado'}
          </span>
        </button>
      </section>

      <section className="web-pagina">
        <div className="web-pagina__texto">
          <strong className="web-pagina__titulo">Información de la página web</strong>
          <small className="web-pagina__detalle">
            {webHabilitada === false
              ? 'Deshabilitada: el asistente no consulta la página web. Los enlaces a la página siguen visibles para todos.'
              : 'Lee la página oficial de North Services y actualiza la información institucional del asistente'}
          </small>
          {estadoWeb?.ultimaActualizacion && !actualizandoWeb && (
            <small className="web-pagina__detalle">
              Última actualización: {new Date(estadoWeb.ultimaActualizacion).toLocaleString('es-PE', { timeZone: 'America/Lima' })}
            </small>
          )}
        </div>
        <div className="web-pagina__controles">
        <button
          type="button"
          role="switch"
          aria-checked={webHabilitada === true}
          aria-label={`Página web: ${webHabilitada ? 'habilitada' : 'deshabilitada'}`}
          onClick={alternarWeb}
          disabled={guardandoWeb || webHabilitada === null}
          className={`interruptor ${webHabilitada ? 'interruptor--on' : 'interruptor--off'}`}
        >
          <span className="interruptor__palanca" />
          <span className="interruptor__texto">
            {webHabilitada === null ? '…' : webHabilitada ? 'Habilitada' : 'Deshabilitada'}
          </span>
        </button>
        <button
          type="button"
          className="web-pagina__boton"
          onClick={actualizarPaginaWeb}
          disabled={actualizandoWeb}
          title="Vuelve a leer https://northservices.com.pe/ y actualiza la información del asistente"
        >
          <FiRefreshCw className={actualizandoWeb ? 'web-pagina__giro' : undefined} aria-hidden="true" />
          {actualizandoWeb ? 'Actualizando…' : 'Actualizar página'}
        </button>
        </div>
      </section>

      {avisoWeb && (
        <div className={`web-pagina__aviso web-pagina__aviso--${avisoWeb.tipo}`} role="status">
          {avisoWeb.tipo === 'error' ? <FiAlertTriangle aria-hidden="true" /> : <FiCheckCircle aria-hidden="true" />}
          <span>{avisoWeb.texto}</span>
        </div>
      )}

      <section className="inventario-sync" aria-labelledby="inventario-sync-titulo">
        <div className="inventario-sync__encabezado">
          <div>
            <h3 id="inventario-sync-titulo">Sincronización de inventarios externos</h3>
            <p>Actualiza el índice de búsqueda del asistente sin mover los inventarios de sus sistemas actuales.</p>
          </div>
          <FiDatabase aria-hidden="true" />
        </div>
        {errorInventarios && <p className="inventario-sync__error" role="alert">{errorInventarios}</p>}
        {iniciandoInventario && (
          <p className="inventario-sync__metrica" role="status">
            Iniciando sincronización del inventario {iniciandoInventario === 'mwd' ? 'MWD' : 'Motores'}…
          </p>
        )}
        <div className="inventario-sync__rejilla">
          {[
            { key: 'mwd', nombre: 'Inventario MWD', ruta: 'mwd' },
            { key: 'motores', nombre: 'Inventario Motores', ruta: 'motores' },
          ].map(({ key, nombre, ruta }) => {
            const estado = estadosInventarios[key] || {};
            const enCurso = estado.estado === 'sincronizando';
            const otraSincronizacionEnCurso = Object.entries(estadosInventarios)
              .some(([tipo, estadoActual]) => tipo !== key && estadoActual.estado === 'sincronizando');
            const bloqueado = enCurso || otraSincronizacionEnCurso || iniciandoInventario !== null;
            const estadoTexto = {
              sincronizando: 'Sincronizando',
              completado: 'Completada',
              error: 'Error en la última sincronización',
            }[estado.estado] || 'Aún no sincronizado';
            return (
              <article className="inventario-sync__tarjeta" key={key}>
                <div className="inventario-sync__tarjeta-cabecera">
                  <strong>{nombre}</strong>
                  <span className={`inventario-sync__estado inventario-sync__estado--${estado.estado || 'pendiente'}`}>
                    {estadoTexto}
                  </span>
                </div>
                <p className="inventario-sync__metrica">
                  Registros vectorizados: <strong>{estado.totalRegistros ?? (cargandoInventarios ? '…' : 0)}</strong>
                </p>
                <p className="inventario-sync__metrica">
                  Última sincronización: <strong>
                    {estado.ultimaSync
                      ? new Date(estado.ultimaSync).toLocaleString('es-PE', { timeZone: 'America/Lima' })
                      : 'Nunca'}
                  </strong>
                </p>
                {enCurso && (
                  <div className="inventario-sync__progreso">
                    <div className="inventario-sync__progreso-detalle">
                      <span>{estado.procesados || 0} de {estado.total || 0} registros</span>
                      <span>{estado.progreso || 0}%</span>
                    </div>
                    <progress value={estado.progreso || 0} max="100" aria-label={`Progreso de ${nombre}`} />
                  </div>
                )}
                {estado.error && <p className="inventario-sync__error" role="alert">{estado.error}</p>}
                <button
                  type="button"
                  className="web-pagina__boton inventario-sync__boton"
                  onClick={() => sincronizarInventario(ruta)}
                  disabled={bloqueado}
                >
                  <FiRefreshCw className={enCurso ? 'web-pagina__giro' : undefined} aria-hidden="true" />
                  {enCurso
                    ? 'Sincronizando…'
                    : iniciandoInventario === key
                      ? 'Iniciando…'
                      : otraSincronizacionEnCurso || iniciandoInventario !== null
                        ? 'Bloqueado mientras se sincroniza el otro inventario'
                        : 'Sincronizar ahora'}
                </button>
              </article>
            );
          })}
        </div>
      </section>

      <div className="panel-conocimiento__tabla-wrap" style={{ marginBottom: '28px' }}>
        <table className="panel-conocimiento__tabla">
          <thead>
            <tr>
              <th>Categoría</th>
              <th>Estado</th>
              <th><span className="panel-conocimiento__oculto">Acciones</span></th>
            </tr>
          </thead>
          <tbody>
            {categorias.filter((categoria) => !categoria.sistema).map((categoria) => (
              <tr key={categoria.id}>
                <td data-label="Categoría">
                  <div className="panel-conocimiento__celda">
                    <span className="panel-conocimiento__categoria">{categoria.nombre}</span>
                    {categoria.descripcion && (
                      <small className="panel-conocimiento__descripcion">{categoria.descripcion}</small>
                    )}
                  </div>
                </td>
                <td data-label="Estado">
                  <div className="panel-conocimiento__celda">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={categoria.activa}
                      aria-label={`${categoria.nombre}: ${categoria.activa ? 'activa' : 'desactivada'}`}
                      onClick={() => alternarActiva(categoria)}
                      disabled={guardandoEstado === categoria.id}
                      className={`interruptor ${categoria.activa ? 'interruptor--on' : 'interruptor--off'}`}
                    >
                      <span className="interruptor__palanca" />
                      <span className="interruptor__texto">
                        {categoria.activa ? 'Activa' : 'Inactiva'}
                      </span>
                    </button>
                  </div>
                </td>
                <td data-label="Acciones">
                  <div className="panel-conocimiento__celda">
                    <button
                      type="button"
                      className="panel-conocimiento__accion"
                      onClick={() => abrirEdicion(categoria)}
                    >
                      <FiEdit2 aria-hidden="true" /> Editar
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {categorias.filter((categoria) => !categoria.sistema).length === 0 && (
              <tr>
                <td colSpan={3} className="panel-conocimiento__celda-vacia">
                  <span className="panel-conocimiento__vacio-tabla">
                    Todavía no hay categorías de conocimiento. Crea la primera al subir un archivo
                    desde <strong>Archivos</strong>.
                  </span>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <h3 className="panel-conocimiento__seccion panel-conocimiento__seccion--roles">Permisos por rol</h3>
      {roles.length === 0 && <p className="panel-conocimiento__vacio">Todavía no hay roles registrados.</p>}
      {roles.map((rol) => {
        const esAdmin = rol.clave === 'administrador';
        const configuracion = borrador[rol.clave] || { categorias: [], modulos: { starlink: false, software_y_manuales: false } };
        return (
          <div key={rol.clave} className="panel-conocimiento__rol">
            <div className="panel-conocimiento__rol-cabecera">
              <div>
                <strong className="panel-conocimiento__rol-nombre">
                  <FiShield aria-hidden="true" /> {rol.rol}
                </strong>
                <small className="panel-conocimiento__rol-detalle">
                  {Number(rol.usuarios || 0)} usuario{Number(rol.usuarios || 0) === 1 ? '' : 's'}
                </small>
                {esAdmin && (
                  <small className="panel-conocimiento__rol-detalle panel-conocimiento__rol-detalle--admin">
                    Acceso total a todas las categorías de conocimeinto.
                  </small>
                )}
                {!esAdmin && !rol.configurado && (
                  <small className="panel-conocimiento__rol-detalle panel-conocimiento__rol-detalle--pendiente">
                    Sin configurar: solo podrá usar las categorías marcadas.
                  </small>
                )}
              </div>
              {!esAdmin && (
                <div className="panel-conocimiento__rol-acciones">
                  <button
                    type="button"
                    className="panel-conocimiento__peligro-boton panel-conocimiento__rol-accion"
                    onClick={() => { setRolPorEliminar(rol); setRolMigrarA(''); }}
                    disabled={eliminandoRol === rol.clave}
                    title={`Eliminar permisos del rol ${rol.rol}`}
                  >
                    <FiTrash2 aria-hidden="true" /> {eliminandoRol === rol.clave ? 'Eliminando…' : 'Eliminar rol'}
                  </button>
                  <button
                    type="button"
                    className="profile-primary-button panel-conocimiento__rol-accion"
                    onClick={() => guardarRol(rol)}
                    disabled={guardandoRol === rol.clave || !hayCambios(rol)}
                  >
                    <FiCheck aria-hidden="true" /> {guardandoRol === rol.clave ? 'Guardando…' : 'Guardar'}
                  </button>
                </div>
              )}
            </div>

<div className="panel-conocimiento__opciones">
              {categorias.filter((categoria) => !categoria.sistema).map((categoria) => {
                // El Administrador marca automáticamente solo lo que está
                // activo; una categoría inactiva no se puede marcar.
                // Las categorías del sistema no llegan hasta aquí: el backend
                // las excluye de este panel porque no son conocimiento que se
                // pueda repartir por rol.
                const marcada = esAdmin
                  ? categoria.activa
                  : configuracion.categorias.includes(categoria.id);
                return (
                  <label
                    key={categoria.id}
                    className={`panel-conocimiento__opcion ${categoria.activa ? '' : 'panel-conocimiento__opcion--inactiva'}`}
                  >
                    <input
                      type="checkbox"
                      checked={marcada}
                      disabled={esAdmin || !categoria.activa}
                      onChange={() => alternarCategoria(rol.clave, categoria.id)}
                    />
                    <span>{categoria.nombre}</span>
                    {!categoria.activa && (
                      <em className="panel-conocimiento__opcion-etiqueta-inactiva">inactiva</em>
                    )}
                  </label>
                );
              })}
            </div>

            {!esAdmin && (
              <>
                <label className="panel-conocimiento__modulo">
                  <input type="checkbox" checked={configuracion.modulos.starlink === true} onChange={() => alternarStarlink(rol.clave)} />
                  <span>Acceso al módulo Starlink</span>
                </label>
                <label className="panel-conocimiento__modulo">
                  <input type="checkbox" checked={configuracion.modulos.software_y_manuales === true} onChange={() => alternarSoftwareYManuales(rol.clave)} />
                  <span>Acceso a Software y Manuales</span>
                </label>
              </>
            )}
          </div>
        );
      })}

      {modalAbierto && editando && (
        <div className="modal-overlay modal-monitoreo-pozo-overlay" role="dialog" aria-modal="true" aria-label="Editar categoría" onClick={(event) => { if (event.target === event.currentTarget) cerrarModal(); }}>
          <div className="modal-monitoreo-pozo modal-monitoreo-pozo-catalog">
            <header className="modal-monitoreo-pozo-header">
              <div>
                <span className="dashboard-eyebrow">Conocimiento</span>
                <h2 style={{ margin: '4px 0 0', color: '#fff', fontSize: 20 }}>Editar categoría</h2>
              </div>
              <button type="button" className="modal-monitoreo-pozo-close" onClick={cerrarModal} aria-label="Cerrar">
                <FiX aria-hidden="true" />
              </button>
            </header>

            <div className="modal-monitoreo-pozo-body">
              <p className="modal-monitoreo-pozo-intro">
                Puedes corregir el nombre y la descripción. Los archivos de la categoría no se ven
                afectados por estos cambios.
              </p>
              <label className="modal-monitoreo-pozo-field">
                Nombre
                <input
                  className="modal-monitoreo-pozo-input"
                  value={formulario.nombre}
                  onChange={(event) => setFormulario((actual) => ({ ...actual, nombre: event.target.value }))}
                  onKeyDown={(event) => { if (event.key === 'Escape') cerrarModal(); }}
                  placeholder="Ej. Mantenimiento"
                />
              </label>
<label className="modal-monitoreo-pozo-field">
                Descripción (opcional)
                <input
                  className="modal-monitoreo-pozo-input"
                  value={formulario.descripcion}
                  onChange={(event) => setFormulario((actual) => ({ ...actual, descripcion: event.target.value }))}
                  onKeyDown={(event) => { if (event.key === 'Escape') cerrarModal(); }}
                  placeholder="Ej. Documentación de mantenimiento de equipos"
                />
              </label>

              {!formulario.nombre?.trim() && (
                <small className="modal-monitoreo-pozo-pista">Escribe un nombre para continuar.</small>
              )}

              <div className="modal-monitoreo-pozo-actions">
                <button type="button" className="btn-monitoreo-pozo-cancel" onClick={cerrarModal}>Cancelar</button>
                <button
                  type="button"
                  className="btn-monitoreo-pozo-primary"
                  disabled={guardandoEdicion || !formulario.nombre?.trim()}
                  onClick={guardarEdicion}
                >
                  {guardandoEdicion ? 'Guardando…' : 'Guardar cambios'}
                </button>
              </div>

              {/* La eliminación se separa de "Guardar cambios" a propósito: es la única
                  acción del panel que borra archivos de forma permanente, así que
                  pide una confirmación explícita antes de ejecutarse. */}
              <div className={`panel-conocimiento__peligro ${pendienteDeBorrar === formulario.id ? 'panel-conocimiento__peligro--confirmando' : ''}`}>
                {pendienteDeBorrar === formulario.id ? (
                  <>
                    <div className="panel-conocimiento__peligro-texto">
                      <strong>¿Eliminar “{formulario.nombre}”?</strong>
                      <small>
                        {totalDocumentos > 0
                          ? `Se borrarán ${totalDocumentos === 1 ? 'su archivo' : `sus ${totalDocumentos} archivos`} y la categoría de forma permanente.`
                          : 'La categoría está vacía y se eliminará de forma permanente.'}
                      </small>
                    </div>
                    <div className="panel-conocimiento__peligro-acciones">
                      <button type="button" className="btn-monitoreo-pozo-cancel" onClick={() => setPendienteDeBorrar(null)} disabled={borrandoCategoria}>
                        <FiX aria-hidden="true" /> Cancelar
                      </button>
                      <button
                        type="button"
                        className="panel-conocimiento__peligro-boton panel-conocimiento__peligro-boton--solido"
                        disabled={borrandoCategoria}
                        onClick={() => confirmarBorrado(false)}
                      >
                        <FiTrash2 aria-hidden="true" />
                        {borrandoCategoria ? 'Eliminando…' : 'Sí, eliminar'}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="panel-conocimiento__peligro-texto">
                      <strong>Eliminar categoría</strong>
                      <small>
                        {totalDocumentos > 0
                          ? `Borras “${formulario.nombre}” junto con ${totalDocumentos === 1 ? 'su archivo' : `sus ${totalDocumentos} archivos`}.`
                          : `Borras “${formulario.nombre}”. No tiene archivos guardados.`}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="panel-conocimiento__peligro-boton"
                      disabled={borrandoCategoria}
                      onClick={() => setPendienteDeBorrar(formulario.id)}
                    >
                      <FiTrash2 aria-hidden="true" /> Eliminar
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {rolPorEliminar && (() => {
        const usuariosRol = Number(rolPorEliminar.usuarios || 0);
        const rolesDestino = roles.filter((r) => r.clave !== rolPorEliminar.clave);
        const cerrarModalRol = () => { setRolPorEliminar(null); setRolMigrarA(''); };
        return (
        <div
          className="modal-overlay modal-monitoreo-pozo-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rol-eliminar-titulo"
          onClick={(event) => { if (event.target === event.currentTarget) cerrarModalRol(); }}
          onKeyDown={(event) => { if (event.key === 'Escape') cerrarModalRol(); }}
        >
          <div className="modal-monitoreo-pozo modal-monitoreo-pozo-confirmacion">
            <header className="modal-monitoreo-pozo-header">
              <div>
                <span className="dashboard-eyebrow">Permisos por rol</span>
                <h2 id="rol-eliminar-titulo" style={{ margin: '4px 0 0', color: '#fff', fontSize: 20 }}>
                  Eliminar rol
                </h2>
              </div>
              <button type="button" className="modal-monitoreo-pozo-close" onClick={cerrarModalRol} aria-label="Cerrar">
                <FiX aria-hidden="true" />
              </button>
            </header>

            <div className="modal-monitoreo-pozo-body">
              <div className="papelera-confirmacion">
                <span className="papelera-confirmacion-icono" aria-hidden="true">
                  <FiAlertTriangle />
                </span>
                <div>
                  <strong>¿Eliminar el rol “{rolPorEliminar.rol}”?</strong>
                  {usuariosRol > 0 ? (
                    <p>
                      Hay <strong>{usuariosRol}</strong> usuario{usuariosRol === 1 ? '' : 's'} con este rol.
                      Debes migrarlos a otro rol antes de eliminarlo.
                    </p>
                  ) : (
                    <p>
                      Se borrarán sus permisos de conocimiento, Starlink y Software y Manuales.
                      Esta acción no se puede deshacer.
                    </p>
                  )}
                </div>
              </div>

              {usuariosRol > 0 && (
                <label className="modal-monitoreo-pozo-field">
                  Migrar usuarios a
                  <select
                    className="modal-monitoreo-pozo-input"
                    value={rolMigrarA}
                    onChange={(event) => setRolMigrarA(event.target.value)}
                  >
                    <option value="">Selecciona un rol destino</option>
                    {rolesDestino.map((r) => (
                      <option key={r.clave} value={r.rol}>{r.rol}</option>
                    ))}
                  </select>
                </label>
              )}

              <div className="modal-monitoreo-pozo-actions">
                <button type="button" className="btn-monitoreo-pozo-cancel" onClick={cerrarModalRol}>
                  <FiX aria-hidden="true" /> Cancelar
                </button>
                <button
                  type="button"
                  className="panel-conocimiento__peligro-boton panel-conocimiento__peligro-boton--solido"
                  disabled={eliminandoRol === rolPorEliminar.clave || (usuariosRol > 0 && !rolMigrarA)}
                  onClick={confirmarEliminacionRol}
                >
                  <FiTrash2 aria-hidden="true" />
                  {eliminandoRol === rolPorEliminar.clave
                    ? 'Eliminando…'
                    : usuariosRol > 0 ? 'Migrar y eliminar' : 'Sí, eliminar'}
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}