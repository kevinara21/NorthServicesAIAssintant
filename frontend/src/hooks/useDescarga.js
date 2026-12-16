import { useCallback } from 'react';
import { API_URL } from '../services/api';
import { useNotification } from '../context/NotificationContext';

// Rutas que se están descargando ahora, para no repetir una descarga si el
// usuario vuelve a hacer clic mientras la primera sigue en curso.
const descargasEnCurso = new Set();

const INTERVALO_AVISO_MS = 200;

function formatearTamano(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function nombreDesdeCabecera(disposicion) {
  if (!disposicion) return null;
  const utf8 = disposicion.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      // Si el nombre viene mal codificado se usa el nombre simple.
    }
  }
  const simple = disposicion.match(/filename=["']?([^;"']+)["']?/i);
  return simple ? simple[1].trim() : null;
}

async function leerError(respuesta) {
  try {
    const data = await respuesta.json();
    if (data?.error) return data.error;
  } catch {
    // La respuesta de error no era JSON.
  }
  return 'No se pudo descargar el archivo.';
}

function guardarEnEquipo(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const enlace = document.createElement('a');
  enlace.href = url;
  enlace.download = nombre;
  document.body.appendChild(enlace);
  enlace.click();
  enlace.remove();
  // Revocar en el mismo instante puede cortar la descarga en algunos navegadores.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Descarga un archivo del backend mostrando un aviso "Descarga en curso" con
 * barra de avance (si el servidor informa el tamaño) y un botón para cancelar.
 *
 * Uso: const descargar = useDescarga();
 *      await descargar({ ruta: '/api/archivos/123/download', token, nombre: 'manual.pdf' });
 */
export default function useDescarga() {
  const {
    notificarProceso,
    actualizarNotificacion,
    eliminarNotificacion,
    notificarExito,
    notificarError,
    notificarInfo,
  } = useNotification();

  return useCallback(async ({ ruta, token, nombre }) => {
    const etiqueta = nombre || 'archivo';

    if (descargasEnCurso.has(ruta)) {
      notificarInfo(`“${etiqueta}” ya se está descargando.`, { titulo: 'Descarga en curso' });
      return false;
    }

    const controlador = new AbortController();
    descargasEnCurso.add(ruta);
    const avisoId = notificarProceso(`Preparando “${etiqueta}”...`, {
      titulo: 'Descarga en curso',
      progreso: 0,
      alCerrar: () => controlador.abort(),
    });

    try {
      const respuesta = await fetch(`${API_URL}${ruta}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controlador.signal,
      });
      if (!respuesta.ok) throw new Error(await leerError(respuesta));

      const nombreFinal = nombreDesdeCabecera(respuesta.headers.get('Content-Disposition')) || etiqueta;
      const total = Number(respuesta.headers.get('Content-Length')) || 0;
      const tipo = respuesta.headers.get('Content-Type') || 'application/octet-stream';

      let blob;
      if (respuesta.body?.getReader) {
        const lector = respuesta.body.getReader();
        const partes = [];
        let recibido = 0;
        let ultimoAviso = 0;

        for (;;) {
          const { done, value } = await lector.read();
          if (done) break;
          partes.push(value);
          recibido += value.length;

          const ahora = Date.now();
          if (ahora - ultimoAviso >= INTERVALO_AVISO_MS) {
            ultimoAviso = ahora;
            if (total > 0) {
              const porcentaje = Math.min(100, (recibido / total) * 100);
              actualizarNotificacion(
                avisoId,
                `“${nombreFinal}”: ${formatearTamano(recibido)} de ${formatearTamano(total)} (${Math.floor(porcentaje)} %)`,
                { progreso: porcentaje }
              );
            } else {
              actualizarNotificacion(
                avisoId,
                `“${nombreFinal}”: ${formatearTamano(recibido)} descargados...`,
                { progreso: null }
              );
            }
          }
        }
        blob = new Blob(partes, { type: tipo });
      } else {
        blob = await respuesta.blob();
      }

      eliminarNotificacion(avisoId);
      guardarEnEquipo(blob, nombreFinal);
      notificarExito(`“${nombreFinal}” (${formatearTamano(blob.size)}) se guardó en tu carpeta de descargas.`, {
        titulo: 'Descarga completa',
      });
      return true;
    } catch (error) {
      eliminarNotificacion(avisoId);
      if (error?.name === 'AbortError') {
        notificarInfo(`Se canceló la descarga de “${etiqueta}”.`, { titulo: 'Descarga cancelada' });
      } else {
        const mensaje = error instanceof TypeError
          ? 'Se perdió la conexión con el servidor durante la descarga.'
          : error.message;
        notificarError(mensaje, { titulo: 'Error de descarga' });
      }
      return false;
    } finally {
      descargasEnCurso.delete(ruta);
    }
  }, [notificarProceso, actualizarNotificacion, eliminarNotificacion, notificarExito, notificarError, notificarInfo]);
}
