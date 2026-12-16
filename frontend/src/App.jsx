import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { NotificationProvider, useNotification } from './context/NotificationContext';
import OilLoader from './components/common/OilLoader';
import ModalInactividad from './components/common/ModalInactividad';
import useSesionSegura from './hooks/useSesionSegura';
import useConexion from './hooks/useConexion';
import { apiFetch, API_URL } from './services/api';

const Login = lazy(() => import('./pages/Login'));
const Dashboard = lazy(() => import('./components/Dashboard'));

const CLAVE_RECARGAS = 'recargas_north_ai';
const UMBRAL_RECARGAS = 5;
const VENTANA_RECARGAS_MS = 7000;

function AppContent() {
  const [usuario, setUsuario] = useState(null);
  const [token, setToken] = useState(null);
  const [cargando, setCargando] = useState(true);
  const conexion = useConexion();
  const conexionAnterior = useRef(conexion);
  const [conexionRestablecida, setConexionRestablecida] = useState(false);
  const [inicioSesion, setInicioSesion] = useState(null);
  const [notificacionesVivas, setNotificacionesVivas] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem('north_ai_notifications') || '[]'); } catch { return []; }
  });
  const bloquearRestaurar = useRef(false);
  const recargaRegistrada = useRef(false);
  const logoutNotificado = useRef(false);
  const { notificarAdvertencia, notificarInfo } = useNotification();

  const handleLogout = useCallback(() => {
    setUsuario(null);
    setToken(null);
    setInicioSesion(null);
    setNotificacionesVivas([]);
    sessionStorage.removeItem('north_ai_notifications');
    localStorage.removeItem('sesion_north_ai');
  }, []);

  const marcarNotificacionesLeidas = useCallback(() => {
    setNotificacionesVivas((prev) => {
      const siguientes = prev.map((n) => ({ ...n, leida: true }));
      try { sessionStorage.setItem('north_ai_notifications', JSON.stringify(siguientes)); } catch { /* noop */ }
      return siguientes;
    });
  }, []);

  const limpiarNotificacionesVivas = useCallback(() => {
    setNotificacionesVivas([]);
    sessionStorage.removeItem('north_ai_notifications');
  }, []);

  const cerrarPorRecargasSospechosas = useCallback(() => {
    if (logoutNotificado.current) return;
    logoutNotificado.current = true;

    bloquearRestaurar.current = true;
    try {
      sessionStorage.removeItem(CLAVE_RECARGAS);
    } catch { /* no-op */ }
    localStorage.removeItem('sesion_north_ai');
    setUsuario(null);
    setToken(null);
    setInicioSesion(null);
    setCargando(false);
  }, []);

  // Muestra los scrollbars rojos del sistema solo mientras el usuario se desplaza
  useEffect(() => {
    let timer;
    const manejarScrollGlobal = () => {
      document.documentElement.classList.add('is-scrolling');
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => document.documentElement.classList.remove('is-scrolling'), 600);
    };
    window.addEventListener('scroll', manejarScrollGlobal, true);
    return () => {
      window.removeEventListener('scroll', manejarScrollGlobal, true);
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Detector de conexión a Internet (2A): al volver la conexión se muestra
  // una franja verde durante 3 segundos.
  useEffect(() => {
    const volvio = conexionAnterior.current !== 'ok' && conexion === 'ok';
    conexionAnterior.current = conexion;
    if (!volvio) {
      if (conexion !== 'ok') setConexionRestablecida(false);
      return undefined;
    }
    setConexionRestablecida(true);
    const temporizador = setTimeout(() => setConexionRestablecida(false), 3000);
    return () => clearTimeout(temporizador);
  }, [conexion]);

  // Protección contra recargas múltiples sospechosas.
  //
  // - Umbral: 5 recargas RÁPIDAS dentro de una ventana de 7 segundos.
  // - El doble-mount de StrictMode (desarrollo) no contabiliza de más porque
  //   `recargaRegistrada` asegura un único conteo por carga real de la app.
  // - En pantallas sin sesión (login) se resetea el contador para evitar falsos
  //   positivos al navegar o desarrollar.
  useEffect(() => {
    if (recargaRegistrada.current) return;
    recargaRegistrada.current = true;

    if (!localStorage.getItem('sesion_north_ai')) {
      sessionStorage.removeItem(CLAVE_RECARGAS);
      return;
    }

    const ahora = Date.now();
    let marcas = [];
    try {
      marcas = JSON.parse(sessionStorage.getItem(CLAVE_RECARGAS) || '[]');
    } catch {
      marcas = [];
    }
    marcas = marcas.filter((marca) => ahora - marca < VENTANA_RECARGAS_MS);
    marcas.push(ahora);
    sessionStorage.setItem(CLAVE_RECARGAS, JSON.stringify(marcas));

    if (marcas.length >= UMBRAL_RECARGAS) {
      cerrarPorRecargasSospechosas();
    }
  }, [cerrarPorRecargasSospechosas]);

  const handleLoginSuccess = useCallback((usuarioData, tokenData) => {
    // Solo permitir login si el usuario está activo
    if (usuarioData?.estado !== 'activo') {
      handleLogout();
      notificarAdvertencia('El administrador aún no ha habilitado su cuenta para el sistema.', {
        titulo: 'Acceso Denegado',
        duracion: 6000,
      });
      return;
    }

    const inicio = Date.now();
    setUsuario(usuarioData);
    setToken(tokenData);
    setInicioSesion(inicio);
    setNotificacionesVivas([]);
    sessionStorage.removeItem('north_ai_notifications');
    localStorage.setItem('sesion_north_ai', JSON.stringify({ usuarioData, tokenData, inicioSesion: inicio }));
  }, [handleLogout, notificarAdvertencia]);

  // Recuperar y validar sesión persistente si el navegador se recarga
  useEffect(() => {
    if (bloquearRestaurar.current) return;
    const sesionGuardada = localStorage.getItem('sesion_north_ai');
    if (!sesionGuardada) {
      setCargando(false);
      return;
    }

    try {
      const { usuarioData, tokenData, inicioSesion: inicioGuardado } = JSON.parse(sesionGuardada);

      if (!usuarioData || !tokenData || usuarioData.estado !== 'activo') {
        localStorage.removeItem('sesion_north_ai');
        setCargando(false);
        return;
      }

      // Validar token y estado activo contra el backend
      apiFetch('/api/perfil', {
        headers: { Authorization: `Bearer ${tokenData}` },
      })
        .then((res) => {
          if (!res.ok) {
            throw new Error('Sesión no válida o cuenta inactiva');
          }
          return res.json();
        })
        .then((data) => {
          if (data.ok && data.usuario?.estado === 'activo') {
            setUsuario(data.usuario);
            setToken(tokenData);
            setInicioSesion(inicioGuardado || Date.now());
          } else {
            handleLogout();
            notificarAdvertencia('El administrador aún no ha habilitado su cuenta para el sistema.', {
              titulo: 'Cuenta no habilitada',
              duracion: 6000,
            });
          }
        })
        .catch(() => {
          // Si el servidor falla o el token expiró, limpiar sesión
          handleLogout();
        })
        .finally(() => {
          setCargando(false);
        });
    } catch {
      localStorage.removeItem('sesion_north_ai');
      setCargando(false);
    }
  }, [handleLogout, notificarAdvertencia]);

  // Temporizador de inactividad + tiempo restante de sesión (2B, 2C)
  const { mostrarModalInactividad, cuentaRegresivaTexto, progresoCierre } = useSesionSegura({
    activo: Boolean(usuario),
    inicioSesion,
    onExpirar: handleLogout,
  });

  useEffect(() => {
    if (!token || !usuario?.uid) return undefined;
    const url = `${API_URL}/api/eventos?token=${encodeURIComponent(token)}`;
    const source = new EventSource(url);

    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (!data || data.tipo === 'conectado') return;
        if (data.actorUid && data.actorUid === usuario.uid) return;
        if (data.mensaje) {
          notificarInfo(data.mensaje, {
            titulo: 'Actualización en vivo',
            duracion: 9000,
          });
          const entrada = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            mensaje: data.mensaje,
            tipo: data.tipo || 'actualizacion',
            fecha: data.fecha || new Date().toISOString(),
            leida: false,
          };
          setNotificacionesVivas((prev) => {
            const siguientes = [entrada, ...prev].slice(0, 30);
            try { sessionStorage.setItem('north_ai_notifications', JSON.stringify(siguientes)); } catch { /* noop */ }
            return siguientes;
          });
        }
      } catch {
        // Ignorar eventos malformados
      }
    };

    return () => {
      source.close();
    };
  }, [token, usuario?.uid, notificarInfo]);

  // Referencia estable: una función nueva en cada render obligaba a redibujar
  // todo el Dashboard aunque nada hubiera cambiado.
  const actualizarUsuario = useCallback(
    (usuarioData) => handleLoginSuccess(usuarioData, token),
    [handleLoginSuccess, token]
  );

  if (cargando) {
    return <OilLoader label="Cargando sistema" />;
  }

  return (
    <div>
      {conexion !== 'ok' && (
        <div className="banner-sin-conexion" role="status">
          {conexion === 'sin_servidor'
            ? 'Sin conexión con el servidor de la plataforma. Revisa tu red Wi-Fi o tu conexión.'
            : 'Sin conexión a Internet. Las funciones de consulta y descarga están pausadas.'}
        </div>
      )}
      {conexion === 'ok' && conexionRestablecida && (
        <div className="banner-sin-conexion banner-sin-conexion--ok" role="status">
          Conexión restablecida. Ya puedes consultar y descargar.
        </div>
      )}
      {!usuario ? (
        <Suspense fallback={<OilLoader label="Cargando acceso" />}>
          <Login onLoginSuccess={handleLoginSuccess} />
        </Suspense>
      ) : (
        <Suspense fallback={<OilLoader label="Cargando panel" />}>
          <Dashboard
            usuario={usuario}
            token={token}
            onLogout={handleLogout}
            inicioSesion={inicioSesion}
            onUsuarioActualizado={actualizarUsuario}
            notificacionesVivas={notificacionesVivas}
            onMarcarNotificacionesLeidas={marcarNotificacionesLeidas}
            onLimpiarNotificacionesVivas={limpiarNotificacionesVivas}
          />
        </Suspense>
      )}
      {usuario && mostrarModalInactividad && (
        <ModalInactividad cuentaRegresivaTexto={cuentaRegresivaTexto} progreso={progresoCierre} />
      )}
    </div>
  );
}

export default function App() {
  return (
    <NotificationProvider>
      <AppContent />
    </NotificationProvider>
  );
}
