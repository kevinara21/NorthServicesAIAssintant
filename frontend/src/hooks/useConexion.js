import { useEffect, useRef, useState } from 'react';
import { API_URL } from '../services/api';

// Cada cuánto se revisa la conexión: más seguido mientras hay un problema,
// para avisar rápido cuando vuelve.
const INTERVALO_NORMAL_MS = 15000;
const INTERVALO_CON_FALLA_MS = 5000;
const TIEMPO_ESPERA_MS = 6000;

/**
 * Estado real de la conexión de la plataforma:
 *  - 'ok':           el servidor responde y tiene salida a Internet.
 *  - 'sin_internet': el equipo o el servidor no tienen Internet.
 *  - 'sin_servidor': no se puede llegar al servidor de la plataforma
 *                    (por ejemplo, un celular que salió de la red local).
 *
 * No basta con navigator.onLine: en Windows sigue en `true` si hay un
 * adaptador virtual (WSL, Hyper-V, VirtualBox) activo, aunque se apague el Wi-Fi.
 */
export default function useConexion() {
  const [estado, setEstado] = useState(() => (
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'sin_internet' : 'ok'
  ));
  const estadoRef = useRef(estado);

  useEffect(() => {
    let cancelado = false;
    let temporizador = null;
    let enCurso = false;

    const programar = () => {
      clearTimeout(temporizador);
      const espera = estadoRef.current === 'ok' ? INTERVALO_NORMAL_MS : INTERVALO_CON_FALLA_MS;
      temporizador = setTimeout(revisar, espera);
    };

    async function revisar() {
      if (cancelado || enCurso) return;
      // Con la pestaña oculta no se revisa; se hace al volver a ella.
      if (document.visibilityState === 'hidden') { programar(); return; }

      enCurso = true;
      let nuevo;
      if (navigator.onLine === false) {
        nuevo = 'sin_internet';
      } else {
        try {
          const respuesta = await fetch(`${API_URL}/api/conexion`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(TIEMPO_ESPERA_MS),
          });
          // Si el backend está apagado, el proxy de Vite responde un error sin
          // el JSON de la plataforma: eso cuenta como "sin servidor".
          const data = await respuesta.json().catch(() => null);
          if (respuesta.ok && data) {
            nuevo = data.internet === false ? 'sin_internet' : 'ok';
          } else {
            nuevo = data && 'ok' in data ? 'ok' : 'sin_servidor';
          }
        } catch {
          nuevo = 'sin_servidor';
        }
      }
      enCurso = false;
      if (cancelado) return;
      setEstado(nuevo);
      estadoRef.current = nuevo;
      programar();
    }

    const revisarYa = () => { clearTimeout(temporizador); revisar(); };
    const alCambiarVisibilidad = () => { if (document.visibilityState === 'visible') revisarYa(); };
    const alPerderRed = () => { setEstado('sin_internet'); estadoRef.current = 'sin_internet'; programar(); };

    window.addEventListener('online', revisarYa);
    window.addEventListener('offline', alPerderRed);
    window.addEventListener('focus', revisarYa);
    document.addEventListener('visibilitychange', alCambiarVisibilidad);
    revisar();

    return () => {
      cancelado = true;
      clearTimeout(temporizador);
      window.removeEventListener('online', revisarYa);
      window.removeEventListener('offline', alPerderRed);
      window.removeEventListener('focus', revisarYa);
      document.removeEventListener('visibilitychange', alCambiarVisibilidad);
    };
  }, []);

  return estado;
}
