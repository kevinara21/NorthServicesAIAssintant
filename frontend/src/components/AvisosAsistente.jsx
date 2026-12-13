import { useEffect, useMemo, useRef, useState } from 'react';
import { FiX } from 'react-icons/fi';
import { FaRobot } from 'react-icons/fa';

// ============================================================================
// Avisos periódicos del Asistente Virtual IA
// ----------------------------------------------------------------------------
// Cada cierto tiempo, con el asistente cerrado, aparece un globo junto al botón
// "IA" recordando lo que el bot puede hacer. Los mensajes rotan y dependen de
// los módulos del usuario. Solo hablan del propósito del asistente: software,
// manuales e inventario (nada de Starlink ni de administración).
//
// Para no molestar:
//   - nunca aparece con el chat abierto ni mientras el usuario escribe en
//     cualquier campo de la página, ni con la pestaña en segundo plano;
//   - el primero sale a los 45 s y los siguientes cada 4 min;
//   - como máximo AVISOS_POR_SESION por carga de la página;
//   - se oculta solo a los 14 s;
//   - se desactiva desde el chat (campana) o con "No mostrar más", y la
//     preferencia se guarda por usuario en localStorage.
// ============================================================================
const PRIMER_AVISO_MS = 45 * 1000;
const INTERVALO_AVISOS_MS = 4 * 60 * 1000;
const DURACION_AVISO_MS = 14 * 1000;
const REINTENTO_MS = 20 * 1000;
const AVISOS_POR_SESION = 5;

export const claveAvisosAsistente = (uid) => `chat_avisos_${uid || 'anonimo'}`;
const claveIndiceAvisos = (uid) => `chat_avisos_indice_${uid || 'anonimo'}`;

export function leerAvisosActivos(uid) {
  try {
    return localStorage.getItem(claveAvisosAsistente(uid)) !== 'false';
  } catch {
    return true;
  }
}

export function guardarAvisosActivos(uid, activos) {
  try {
    localStorage.setItem(claveAvisosAsistente(uid), String(activos));
  } catch {
    // Sin almacenamiento la preferencia dura solo esta sesión.
  }
}

function unirConY(elementos) {
  if (elementos.length <= 1) return elementos.join('');
  return `${elementos.slice(0, -1).join(', ')} y ${elementos[elementos.length - 1]}`;
}

function construirMensajes({ nombre, puedeUsarManuales }) {
  const temas = [
    puedeUsarManuales ? 'el software' : null,
    puedeUsarManuales ? 'los manuales' : null,
    'el inventario',
  ].filter(Boolean);
  const saludo = nombre ? `¡Hola, ${nombre}!` : '¡Hola!';
  const mensajes = [
    `${saludo} Si tienes alguna duda, pregúntame sobre ${unirConY(temas)} que están cargados.`,
    '¿Necesitas un conteo rápido? Pregúntame "¿Cuántos motores tenemos?" o "¿Dónde están las baterías?".',
  ];
  if (puedeUsarManuales) {
    mensajes.push('¿Buscas un manual técnico o un software? Pregúntame y te comparto el documento para descargarlo.');
  }
  mensajes.push('Recuerda que puedo leerte las respuestas en voz alta y que puedes descargar la conversación.');
  return mensajes;
}

function usuarioEstaEscribiendo() {
  const activo = document.activeElement;
  if (!activo) return false;
  if (activo.isContentEditable) return true;
  const etiqueta = activo.tagName;
  return etiqueta === 'TEXTAREA' || etiqueta === 'SELECT'
    || (etiqueta === 'INPUT' && !['button', 'checkbox', 'radio', 'submit', 'reset'].includes(activo.type));
}

export default function AvisosAsistente({
  uid,
  nombre,
  activo,
  asistenteAbierto,
  puedeUsarManuales,
  onAbrirAsistente,
  onDesactivar,
}) {
  const [aviso, setAviso] = useState(null);
  const mostradosRef = useRef(0);
  const ocultarRef = useRef(null);

  const mensajes = useMemo(
    () => construirMensajes({ nombre, puedeUsarManuales }),
    [nombre, puedeUsarManuales]
  );

  useEffect(() => {
    if (!activo || asistenteAbierto) {
      setAviso(null);
      return undefined;
    }

    let temporizador = null;
    const programar = (espera) => {
      temporizador = setTimeout(intentarMostrar, espera);
    };

    function intentarMostrar() {
      if (mostradosRef.current >= AVISOS_POR_SESION) return;
      // Si el usuario está escribiendo o la pestaña no está visible se
      // reintenta en un rato, sin interrumpir.
      if (document.visibilityState !== 'visible' || usuarioEstaEscribiendo()) {
        programar(REINTENTO_MS);
        return;
      }
      let indice = 0;
      try {
        indice = Number(localStorage.getItem(claveIndiceAvisos(uid))) || 0;
        localStorage.setItem(claveIndiceAvisos(uid), String((indice + 1) % mensajes.length));
      } catch {
        indice = mostradosRef.current;
      }
      mostradosRef.current += 1;
      setAviso({ id: Date.now(), texto: mensajes[indice % mensajes.length] });
      clearTimeout(ocultarRef.current);
      ocultarRef.current = setTimeout(() => setAviso(null), DURACION_AVISO_MS);
      programar(INTERVALO_AVISOS_MS);
    }

    programar(mostradosRef.current === 0 ? PRIMER_AVISO_MS : INTERVALO_AVISOS_MS);
    return () => clearTimeout(temporizador);
  }, [activo, asistenteAbierto, mensajes, uid]);

  useEffect(() => () => clearTimeout(ocultarRef.current), []);

  if (!aviso || !activo || asistenteAbierto) return null;

  return (
    <div className="asistente-aviso" role="status" aria-live="polite" key={aviso.id}>
      <button
        type="button"
        className="asistente-aviso__cuerpo"
        onClick={() => {
          setAviso(null);
          onAbrirAsistente?.();
        }}
        title="Abrir el asistente"
      >
        <span className="asistente-aviso__icono" aria-hidden="true"><FaRobot /></span>
        <span className="asistente-aviso__texto">{aviso.texto}</span>
      </button>
      <div className="asistente-aviso__acciones">
        <button
          type="button"
          className="asistente-aviso__enlace"
          onClick={() => {
            setAviso(null);
            onDesactivar?.();
          }}
        >
          No mostrar más
        </button>
      </div>
      <button
        type="button"
        className="asistente-aviso__cerrar"
        aria-label="Cerrar aviso"
        onClick={() => setAviso(null)}
      >
        <FiX aria-hidden="true" />
      </button>
    </div>
  );
}
