import React, { useState, useEffect, useRef } from 'react';
import { FiCheck, FiCopy, FiDownload, FiExternalLink, FiSettings, FiTrash2, FiVolume2, FiVolumeX } from 'react-icons/fi';
import {
  MdHeadset, MdHeadsetOff, MdStop, MdVolumeUp,
  MdThumbUp, MdThumbDown, MdOutlineThumbUp, MdOutlineThumbDown,
} from 'react-icons/md';
import { API_URL } from '../services/api';
import useDescarga from '../hooks/useDescarga';
import { useNotification } from '../context/NotificationContext';

// Motivos fijos de "no útil" (el registro es anónimo: nunca se envía texto libre).
const MOTIVOS_DISLIKE = [
  { id: 'incorrecta', etiqueta: 'Incorrecta' },
  { id: 'incompleta', etiqueta: 'Incompleta' },
  { id: 'fuente_equivocada', etiqueta: 'Fuente equivocada' },
  { id: 'no_entendio', etiqueta: 'No entendió la pregunta' },
];

// ============================================================================
// Mapeo de entorno / Dev Logger
// ============================================================================
// Solo imprime mensajes de depuración cuando la app corre en desarrollo
// (vite dev / import.meta.env.DEV === true). En producción estos calls son
// no-ops y no generan ni overhead ni salida en consola.
const IS_DEV = Boolean(import.meta.env?.DEV);

const logDebug = IS_DEV
  ? (...args) => console.log('[CHATBOT]', ...args)
  : () => {};

// ============================================================================
// VOZ DEL BOT (TTS)
// ----------------------------------------------------------------------------
// Esta es la voz que usa el asistente para leer TODAS sus respuestas (tanto el
// botón "Escuchar" como la lectura automática).
//
// Ve cambiando INDICE_VOZ_BOT para escuchar una voz distinta cada vez:
//   0 = VOCES_BOT[0], 1 = VOCES_BOT[1], 2 = VOCES_BOT[2], etc.
// Cuando encuentres la voz que te gusta, deja ese número fijo aquí.
//
// Si el texto de VOCES_BOT[INDICE_VOZ_BOT] no coincide con ninguna voz del
// sistema, se usa la selección automática (voz masculina en español).
// Pon INDICE_VOZ_BOT = null para volver a la selección automática.
//
// Las voces reales del sistema se imprimen en consola (solo en desarrollo):
//   [CHATBOT] Voces disponibles: ...
//   [CHATBOT] Voz en uso: ...
// ============================================================================
const VOCES_BOT = [
  'Microsoft Pablo',
  'Microsoft Raul',
  'Microsoft Jorge',
  'Microsoft Diego',
  'Microsoft Carlos',
  'Microsoft Helena',
  'Microsoft Laura',
  'Microsoft Sabina',
  'Google español',
  'es-ES',
];

const INDICE_VOZ_BOT = 2;

// Bandera a nivel módulo: el log de carga se imprime UNA SOLA VEZ por
// recarga real de la página, sin importar re-montajes de React 19.
let chatbotLogImpreso = false;

// ============================================================================
// Helpers de formato
// ============================================================================
function limpiarFormatoRespuesta(texto) {
  return texto
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/(^|\n)\s*\*\s+/g, '$1- ')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/_(.*?)_/g, '$1');
}

// Hora local (Perú) del mensaje. Acepta Date o el número que guarda el
// historial en localStorage; devuelve '' si la marca no es válida para que
// los mensajes antiguos (sin hora) no muestren texto raro.
function formatearHoraMensaje(marca) {
  if (!marca) return '';

  const fecha = marca instanceof Date ? marca : new Date(marca);
  if (Number.isNaN(fecha.getTime())) return '';

  return fecha.toLocaleTimeString('es-PE', {
    timeZone: 'America/Lima',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatearDuracionRespuesta(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

const estilosEnlaceChat = {
  color: 'var(--color-link)',
  textDecoration: 'underline',
  textDecorationThickness: '1.5px',
  textUnderlineOffset: '2px',
  fontWeight: 600,
  wordBreak: 'break-all',
};

function renderizarTextoEnriquecido(texto, esUsuario = false) {
  const textoLimpio = limpiarFormatoRespuesta(texto);
  const patron = /(https?:\/\/[^\s<>)'"\]}]+)|([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})|(\+[\d\s()-]{7,18}\d)/g;
  const fragmentos = [];
  let ultimoIndex = 0;
  let coincidencia;
  let llave = 0;
  while ((coincidencia = patron.exec(textoLimpio)) !== null) {
    if (coincidencia.index > ultimoIndex) {
      fragmentos.push(textoLimpio.slice(ultimoIndex, coincidencia.index));
    }
    const [completo, url, email, telefono] = coincidencia;
    let enlace = null;
    if (url) {
      enlace = { href: url, texto: url, externo: true };
    } else if (email) {
      enlace = { href: `mailto:${email}`, texto: email };
    } else if (telefono) {
      const digitos = telefono.replace(/\D/g, '');
      enlace = { href: `https://wa.me/${digitos}`, texto: telefono, externo: true };
    }
    if (enlace) {
      fragmentos.push(
        <a
          key={llave++}
          href={enlace.href}
          target={enlace.externo ? '_blank' : undefined}
          rel={enlace.externo ? 'noreferrer' : undefined}
          style={esUsuario ? { ...estilosEnlaceChat, color: '#ffffff' } : estilosEnlaceChat}
        >
          {enlace.texto}
        </a>
      );
    } else {
      fragmentos.push(completo);
    }
    ultimoIndex = coincidencia.index + completo.length;
  }
  if (ultimoIndex < textoLimpio.length) {
    fragmentos.push(textoLimpio.slice(ultimoIndex));
  }
  return fragmentos;
}

// ============================================================================
// Respuestas del bot con formato ligero (listas y negritas)
// ----------------------------------------------------------------------------
// Las respuestas rápidas del inventario llegan como texto con viñetas
// ("- **Código 1** — PDM ..."), listas numeradas ("1. ...") y sublistas con
// dos espacios ("  - ..."). Se convierten en <ul>/<ol> reales y **negritas**
// en <strong>, sin depender de una librería de markdown completa. Lo demás
// (enlaces, correos, teléfonos) sigue pasando por renderizarTextoEnriquecido.
// ============================================================================
const PATRON_ITEM_LISTA = /^(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)$/;
const PATRON_TITULO = /^\s*#{1,6}\s+(.*)$/;

// Con `guia` (lectura en voz alta) cada palabra visible se numera en orden y
// se resalta la que coincide con guia.objetivo. El orden es el mismo que el de
// palabrasParaVoz, que usa este mismo recorrido (lineasVisibles): las viñetas
// no se leen ni se cuentan, y los ** tampoco.
function renderizarPalabrasConGuia(texto, prefijo, guia) {
  return String(texto).split(/(\s+)/).map((token, i) => {
    if (!token) return token;
    if (/^\s+$/.test(token)) {
      guia.continua = false;
      return token;
    }
    // Una palabra partida por la negrita ("**Nota**:") es UNA sola palabra,
    // igual que para la voz: el trozo que sigue sin espacio usa el mismo índice.
    let indice;
    if (guia.continua && i === 0) {
      indice = guia.contador - 1;
    } else {
      indice = guia.contador;
      guia.contador += 1;
    }
    guia.continua = true;
    if (indice === guia.objetivo) {
      return <mark key={`${prefijo}-g${i}`} className="chat-guia-palabra">{token}</mark>;
    }
    return <React.Fragment key={`${prefijo}-g${i}`}>{renderizarTextoEnriquecido(token)}</React.Fragment>;
  });
}

function renderizarInline(texto, prefijo, guia = null) {
  // Cada línea empieza una palabra nueva.
  if (guia) guia.continua = false;
  const pintar = (fragmento, llave) => (guia
    ? renderizarPalabrasConGuia(fragmento, llave, guia)
    : renderizarTextoEnriquecido(fragmento));
  return String(texto)
    .split(/(\*\*[^*\n]+?\*\*)/g)
    .filter((parte) => parte !== '')
    .map((parte, i) => {
      const negrita = /^\*\*([^*\n]+?)\*\*$/.exec(parte);
      if (negrita) {
        return <strong key={`${prefijo}-b${i}`}>{pintar(negrita[1], `${prefijo}-b${i}`)}</strong>;
      }
      return <React.Fragment key={`${prefijo}-t${i}`}>{pintar(parte, `${prefijo}-t${i}`)}</React.Fragment>;
    });
}

function analizarBloquesRespuesta(texto) {
  const bloques = [];
  let separado = true;
  String(texto || '').replace(/\r\n/g, '\n').split('\n').forEach((linea) => {
    if (!linea.trim()) {
      separado = true;
      return;
    }
    const ultimo = bloques[bloques.length - 1];
    const item = PATRON_ITEM_LISTA.exec(linea);
    if (item) {
      const sangria = item[1].replace(/\t/g, '  ').length;
      const ordenada = Boolean(item[2]);
      const contenido = item[3];
      const esLista = ultimo && (ultimo.tipo === 'ul' || ultimo.tipo === 'ol');
      if (sangria >= 2 && esLista && ultimo.items.length) {
        ultimo.items[ultimo.items.length - 1].hijos.push({ texto: contenido, ordenada });
      } else if (esLista && ultimo.tipo === (ordenada ? 'ol' : 'ul')) {
        ultimo.items.push({ texto: contenido, hijos: [] });
      } else {
        bloques.push({
          tipo: ordenada ? 'ol' : 'ul',
          inicio: ordenada ? Number(item[2]) : undefined,
          items: [{ texto: contenido, hijos: [] }],
        });
      }
      separado = false;
      return;
    }
    const titulo = PATRON_TITULO.exec(linea);
    if (titulo) {
      bloques.push({ tipo: 'titulo', texto: titulo[1] });
      separado = true;
      return;
    }
    if (!separado && ultimo?.tipo === 'p') {
      ultimo.lineas.push(linea.trim());
    } else {
      bloques.push({ tipo: 'p', lineas: [linea.trim()] });
    }
    separado = false;
  });
  return bloques;
}

// Líneas de texto en el MISMO orden en que renderizarRespuestaBot las pinta
// (títulos, párrafos, elementos y subelementos de lista), sin viñetas ni **.
// La lectura en voz alta parte de aquí, así cada palabra resaltada es
// exactamente una palabra de la narración.
const PATRON_NEGRITA = /\*\*([^*\n]+?)\*\*/g;
function lineasVisibles(texto) {
  const lineas = [];
  analizarBloquesRespuesta(texto).forEach((bloque) => {
    if (bloque.tipo === 'titulo') lineas.push(bloque.texto);
    else if (bloque.tipo === 'p') lineas.push(...bloque.lineas);
    else {
      bloque.items.forEach((item) => {
        lineas.push(item.texto);
        item.hijos.forEach((hijo) => lineas.push(hijo.texto));
      });
    }
  });
  return lineas.map((linea) => String(linea).replace(PATRON_NEGRITA, '$1'));
}

// palabraGuia: índice de la palabra que se está leyendo en voz alta (o null).
function renderizarRespuestaBot(texto, palabraGuia = null) {
  const bloques = analizarBloquesRespuesta(texto);
  const guia = palabraGuia == null ? null : { objetivo: palabraGuia, contador: 0 };
  return (
    <div className="chat-md">
      {bloques.map((bloque, b) => {
        if (bloque.tipo === 'titulo') {
          return <p key={b} className="chat-md__titulo">{renderizarInline(bloque.texto, `h${b}`, guia)}</p>;
        }
        if (bloque.tipo === 'p') {
          return (
            <p key={b} className="chat-md__p">
              {bloque.lineas.map((linea, l) => (
                <React.Fragment key={l}>
                  {l > 0 && <br />}
                  {renderizarInline(linea, `p${b}-${l}`, guia)}
                </React.Fragment>
              ))}
            </p>
          );
        }
        const Lista = bloque.tipo === 'ol' ? 'ol' : 'ul';
        return (
          <Lista key={b} className="chat-md__lista" start={bloque.inicio}>
            {bloque.items.map((item, k) => (
              <li key={k}>
                {renderizarInline(item.texto, `l${b}-${k}`, guia)}
                {item.hijos.length > 0 && (
                  <ul className="chat-md__lista chat-md__lista--anidada">
                    {item.hijos.map((hijo, h) => (
                      <li key={h}>{renderizarInline(hijo.texto, `l${b}-${k}-${h}`, guia)}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </Lista>
        );
      })}
    </div>
  );
}

// Respuesta del bot memorizada: mientras llega una respuesta nueva (decenas de
// actualizaciones por segundo) o se lee otra en voz alta, los mensajes
// anteriores ya no se vuelven a analizar ni a dibujar; solo cambia el mensaje
// cuyo texto o palabra resaltada cambió.
const RespuestaBot = React.memo(function RespuestaBot({ texto, palabraGuia }) {
  return renderizarRespuestaBot(texto, palabraGuia);
});

// Mensajes que se guardan en el navegador (los más recientes).
const MAX_HISTORIAL_GUARDADO = 100;
// El guardado espera a que el texto deje de cambiar: antes se serializaba
// todo el historial en cada fragmento recibido durante la respuesta.
const ESPERA_GUARDADO_MS = 800;

// ============================================================================
// Componente principal
// ============================================================================
export default function Chatbot({
  token,
  uid,
  nombreUsuario,
  abierto = true,
  avisosActivos = true,
  onCambiarAvisos,
}) {
  // Log de carga (solo 1 vez por vida de la página y solo en dev)
  useEffect(() => {
    if (chatbotLogImpreso) return;
    chatbotLogImpreso = true;
    logDebug('====================================');
    logDebug('Chatbot.jsx CARGADO');
    logDebug('API_URL:', API_URL);
    logDebug('====================================');
  }, []);

  const descargarArchivo = useDescarga();
  const [mensajeCopiado, setMensajeCopiado] = useState(null);
  const temporizadorCopiadoRef = useRef(null);

  // Copia la respuesta sin el formato Markdown (** , #, viñetas con *).
  // En la red local (http://IP) el navegador no ofrece navigator.clipboard
  // porque no es un contexto seguro; ahí se usa el método clásico.
  const copiarRespuesta = async (texto, indice) => {
    const limpio = limpiarFormatoRespuesta(String(texto || '')).trim();
    let copiado = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(limpio);
        copiado = true;
      }
    } catch {
      copiado = false;
    }
    if (!copiado) {
      const area = document.createElement('textarea');
      area.value = limpio;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { copiado = document.execCommand('copy'); } catch { copiado = false; }
      area.remove();
    }
    if (!copiado) return;
    setMensajeCopiado(indice);
    clearTimeout(temporizadorCopiadoRef.current);
    temporizadorCopiadoRef.current = setTimeout(() => setMensajeCopiado(null), 2000);
  };
  const [pregunta, setPregunta] = useState('');
  const [configAbierta, setConfigAbierta] = useState(false);
  const configRef = useRef(null);

  // El menú de configuración se cierra al hacer clic fuera, con Escape o al
  // cerrar el panel del asistente.
  useEffect(() => {
    if (!configAbierta) return undefined;
    const alClicFuera = (evento) => {
      if (!configRef.current?.contains(evento.target)) setConfigAbierta(false);
    };
    const alEscape = (evento) => {
      if (evento.key === 'Escape') setConfigAbierta(false);
    };
    document.addEventListener('mousedown', alClicFuera);
    document.addEventListener('keydown', alEscape);
    return () => {
      document.removeEventListener('mousedown', alClicFuera);
      document.removeEventListener('keydown', alEscape);
    };
  }, [configAbierta]);

  useEffect(() => {
    if (!abierto) setConfigAbierta(false);
  }, [abierto]);

  const [historial, setHistorial] = useState([]);
  const [cargando, setCargando] = useState(false);
  const { notificarError } = useNotification();

  // Cada usuario decide si quiere valorar las respuestas (activado por
  // defecto). Se guarda por usuario en este navegador.
  const claveValorar = `chat_valorar_respuestas_${uid || 'anonimo'}`;
  const [valorarRespuestas, setValorarRespuestas] = useState(true);
  useEffect(() => {
    try {
      setValorarRespuestas(localStorage.getItem(claveValorar) !== 'false');
    } catch {
      setValorarRespuestas(true);
    }
  }, [claveValorar]);
  const cambiarValorarRespuestas = (activo) => {
    setValorarRespuestas(activo);
    try {
      localStorage.setItem(claveValorar, String(activo));
    } catch {
      // La preferencia vale para esta sesión aunque no se pueda guardar.
    }
  };

  // Valoración útil / no útil de una respuesta. Se marca al instante y se revierte si el
  // servidor no lo guarda. Volver a pulsar el mismo botón quita el voto.
  const valorarRespuesta = async (indice, valor, motivo = null) => {
    const mensaje = historial[indice];
    if (!mensaje?.consultaId) return;
    const anterior = mensaje.valoracion || null;
    const nueva = valor ? { valor, motivo } : null;

    const ponerValoracion = (valoracion) => setHistorial((prev) => prev.map((item, i) => (
      i === indice && item.consultaId === mensaje.consultaId ? { ...item, valoracion } : item
    )));

    ponerValoracion(nueva);
    try {
      const respuesta = await fetch(`${API_URL}/api/consultas/${mensaje.consultaId}/valoracion`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ valor: nueva?.valor ?? null, motivo: nueva?.motivo ?? null }),
      });
      if (!respuesta.ok) {
        const datos = await respuesta.json().catch(() => ({}));
        throw new Error(datos.error || 'No se pudo guardar tu valoración.');
      }
    } catch (error) {
      ponerValoracion(anterior);
      notificarError(error.message || 'No se pudo guardar tu valoración.');
    }
  };
  const [sonidoRespuesta, setSonidoRespuesta] = useState(() => {
    try {
      return localStorage.getItem('chat_sonido_respuesta') !== 'false';
    } catch {
      return true;
    }
  });
  const [vozRespuesta, setVozRespuesta] = useState(() => {
    try {
      return localStorage.getItem('chat_voz_respuesta') === 'true';
    } catch {
      return false;
    }
  });
  const sonidoRespuestaRef = useRef(sonidoRespuesta);
  const vozRespuestaRef = useRef(vozRespuesta);
  const contextoAudioRef = useRef(null);
  const utteranceEnCursoRef = useRef(null);
  const indiceBotAutoRef = useRef(null);
  const temporizadorGuiaRef = useRef(null);
  const abortRef = useRef(null);
  const [mensajeLeyendo, setMensajeLeyendo] = useState(null);
  const [palabraLeyendo, setPalabraLeyendo] = useState(null);

  useEffect(() => {
    try {
      localStorage.setItem('chat_sonido_respuesta', String(sonidoRespuesta));
    } catch {
      // El sonido sigue disponible durante esta sesión aunque no se pueda guardar la preferencia.
    }
  }, [sonidoRespuesta]);

  useEffect(() => {
    try {
      localStorage.setItem('chat_voz_respuesta', String(vozRespuesta));
    } catch {
      // La preferencia de voz no se guarda, pero funciona esta sesión.
    }
    vozRespuestaRef.current = vozRespuesta;
  }, [vozRespuesta]);

  useEffect(() => () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (contextoAudioRef.current && contextoAudioRef.current.state !== 'closed') {
      contextoAudioRef.current.close();
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignorar
      }
    }
    if (temporizadorGuiaRef.current) {
      clearInterval(temporizadorGuiaRef.current);
      temporizadorGuiaRef.current = null;
    }
    utteranceEnCursoRef.current = null;
  }, []);

  // En móviles, el motor de voz (speechSynthesis) solo acepta speak() si hubo
  // una activación del usuario reciente. Como la respuesta puede tardar varios
  // segundos, el gesto caduca y la voz se ignora en silencio. Se "desbloquea"
  // el motor disparando un speak() vacío dentro del gesto de enviar; luego se
  // cancela para que no suene nada.
  const desbloquearSintesisVoz = () => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    try {
      const sintesis = window.speechSynthesis;
      const desbloqueo = new SpeechSynthesisUtterance(' ');
      desbloqueo.volume = 0;
      desbloqueo.lang = 'es-ES';
      sintesis.speak(desbloqueo);
      sintesis.cancel();
      sintesis.resume?.();
    } catch (error) {
      logDebug('No se pudo desbloquear la síntesis de voz:', error);
    }
  };

  const habilitarAudioParaRespuesta = () => {
    desbloquearSintesisVoz();
    if (!sonidoRespuestaRef.current || typeof window === 'undefined') return;
    const AudioContexto = window.AudioContext || window.webkitAudioContext;
    if (!AudioContexto) return;

    try {
      contextoAudioRef.current ||= new AudioContexto();
      contextoAudioRef.current.resume().catch((error) => {
        logDebug('No se pudo habilitar el sonido de respuesta:', error);
      });
    } catch (error) {
      logDebug('No se pudo preparar el sonido de respuesta:', error);
    }
  };

  // Las viñetas y números de lista al inicio de línea no se leen ("guion",
  // "uno punto"): la lista ya se ve en pantalla y así el sombreado cuenta las
  // mismas palabras que renderizarRespuestaBot.
  // Unidades y siglas técnicas de perforación / MWD-LWD. El TTS del navegador
  // pronuncia mal las unidades compuestas y las abreviaturas (Ft/Lbs, PSI,
  // GPM...), así que se dicen en español. Se aplican a UNA palabra visible a
  // la vez: lo que se dice puede tener varias palabras sin descuadrar el
  // resaltado, porque cada palabra visible conserva su propio índice.
  const UNIDADES_HABLADAS = [
    [/\bft[\s/.-]*lbs?\b/gi, 'pies libra'],
    [/\blbs?[\s/.-]*ft\b/gi, 'libras pie'],
    [/\bkN[\s/.-]*m\b/g, 'kilonewton metro'],
    [/\bN[\s/.-]*m\b/g, 'newton metro'],
    [/\bkg[\s/.-]*cm(?:2|²)\b/gi, 'kilogramos por centímetro cuadrado'],
    [/\bkg[\s/.-]*m\b/gi, 'kilogramo metro'],
    [/\blbf\b/gi, 'libras fuerza'],
    [/\bkgf\b/gi, 'kilogramos fuerza'],
    [/\bpsi\b/gi, 'psi'],
    [/\bkpa\b/gi, 'kilopascales'],
    [/\bmpa\b/gi, 'megapascales'],
    [/\bGPM\b/g, 'galones por minuto'],
    [/\bLPM\b/g, 'litros por minuto'],
    [/\bm[/.-]h\b/gi, 'metros por hora'],
    [/\bm[/.-]s\b/gi, 'metros por segundo'],
    [/\bft[\s/.-]*h(?:r)?\b/gi, 'pies por hora'],
    [/\bft[\s/.-]*min\b/gi, 'pies por minuto'],
    [/^mm$/i, 'milímetros'],
    [/^cm$/i, 'centímetros'],
    [/^km$/i, 'kilómetros'],
    [/^in$/i, 'pulgadas'],
    [/^(?:feet|ft)$/i, 'pies'],
    [/^kg$/i, 'kilogramos'],
    [/^lbs?$/i, 'libras'],
    [/^m3$/i, 'metros cúbicos'],
    [/^gal$/i, 'galones'],
    [/^bbl$/i, 'barriles'],
    [/°C$/, ' grados centígrados'],
    [/°F$/, ' grados Fahrenheit'],
    [/^Hz$/, 'hertz'],
    [/^kHz$/, 'kilohertz'],
  ];
  // "5 L", "12 V", "3 A": solo con una cifra delante, para no leer "S.R.L."
  // como "S.R.litros".
  const UNIDADES_TRAS_CIFRA = { L: 'litros', V: 'voltios', A: 'amperios' };

  // Lo que la voz dice por UNA palabra visible.
  //  - Quita símbolos que no se leen (*, `, #, |, ~, >) y el guion bajo
  //    ("ZBOOK_SURESHOT" se dice "ZBOOK SURESHOT").
  //  - Números de 5 o más cifras (101119) se dicen dígito por dígito: la voz
  //    los confundía con fechas.
  //  - Códigos que mezclan letras y números (2MQ450072T, TMXD1001) se dicen
  //    carácter por carácter: si no, la voz a veces junta los dígitos en una
  //    cifra enorme y a veces los deletrea.
  const hablarPalabra = (visible, anterior = '') => {
    const limpia = String(visible)
      .replace(/<[^>]+>/g, ' ')
      .replace(/[*`#|~>]/g, '')
      .replace(/_/g, ' ')
      .trim();
    if (!limpia) return '';
    // Separadores de las fichas ("Operative · 44%", "656 — Operative"): no se
    // leen, solo marcan una pausa.
    if (/^[—–·•|]+$/.test(limpia)) return ',';
    if (/^S\/\.?$/i.test(limpia)) return 'soles';
    const cifraAntes = /^\d+(?:[.,]\d+)?$/.test(String(anterior).replace(/[^\d.,]/g, '') || 'x');
    return limpia.split(/\s+/).map((parte) => {
      const piezas = parte.match(/^([^\p{L}\p{N}°]*)(.*?)([^\p{L}\p{N}%°]*)$/u) || ['', '', parte, ''];
      let [, antes, nucleo, despues] = piezas;
      if (cifraAntes && UNIDADES_TRAS_CIFRA[nucleo]) {
        nucleo = UNIDADES_TRAS_CIFRA[nucleo];
      } else if (/^\d{5,}$/.test(nucleo)) {
        nucleo = nucleo.split('').join(' ');
      } else if (nucleo.length >= 3 && /^[\p{L}\p{N}]+$/u.test(nucleo) && /\d/.test(nucleo) && /\p{L}/u.test(nucleo)) {
        nucleo = nucleo.toUpperCase().split('').join(' ');
      } else {
        nucleo = UNIDADES_HABLADAS.reduce((acumulado, [patron, reemplazo]) => acumulado.replace(patron, reemplazo), nucleo);
      }
      return `${antes}${nucleo}${despues}`;
    }).join(' ').trim();
  };

  // Una entrada por cada palabra VISIBLE (mismo recorrido y mismo corte por
  // espacios que el render), con lo que la voz dice por ella. Al final de
  // cada línea se agrega una coma para que la voz haga una pausa entre
  // elementos de una lista. Por construcción, el índice i de esta lista es
  // el índice i que resalta el render: no pueden descuadrarse.
  const palabrasParaVoz = (texto) => {
    const palabras = [];
    lineasVisibles(texto).forEach((linea) => {
      const tokens = linea.split(/\s+/).filter(Boolean);
      tokens.forEach((token, i) => {
        let hablada = hablarPalabra(token, tokens[i - 1] || '');
        if (i === tokens.length - 1 && hablada && !/[.,;:!?…]$/.test(hablada)) hablada += ',';
        palabras.push(hablada);
      });
    });
    return palabras;
  };

  // Devuelve la voz elegida en VOCES_BOT[INDICE_VOZ_BOT] si existe en el sistema.
  const elegirVozDelBot = (voces) => {
    const elegido = VOCES_BOT[INDICE_VOZ_BOT];
    if (!elegido) return null;
    const objetivo = String(elegido).toLowerCase();
    return voces.find((voz) => String(voz?.name || '').toLowerCase().includes(objetivo)) || null;
  };

  // Elige la mejor voz disponible: prioriza una voz masculina en español.
  const elegirVozEspanolMasculina = (voces) => {
    const nombresHombres = 'jorge diego raul pablo carlos antonio miguel hernan juan manuel pedro javier francisco alberto hugo ramon victor emilio sergio daniel cristian andres alex ruben oscar luis mariano ignacio enrique fernando ricardo arturo guillermo alejandro roberto tomas juanpa';
    const nombresMujeres = 'elvira isabel isabela helena catalina lola lucia monica mónica rosa elena patricia gabriela carmen conchita soledad nuria irene beatriz ana sara sofia maria valeria laura paulina';
    const nombreVoz = (voz) => String(voz?.name || '').toLowerCase();
    const esEspanol = (voz) => /^es([-_]|$)/i.test(String(voz?.lang || ''));
    const contieneHombre = (voz) => nombresHombres.split(/\s+/).some((n) => nombreVoz(voz).includes(n));
    const contieneMujer = (voz) => nombresMujeres.split(/\s+/).some((n) => nombreVoz(voz).includes(n));

    return voces.find((voz) => esEspanol(voz) && contieneHombre(voz))
      || voces.find((voz) => esEspanol(voz) && !contieneMujer(voz))
      || voces.find((voz) => esEspanol(voz))
      || voces.find((voz) => contieneHombre(voz) && !contieneMujer(voz))
      || voces[0]
      || null;
  };

  const narrarTexto = (texto, indice) => {
    const sintesis = window.speechSynthesis;
    const rate = 1.25;
    let arranco = false;
    let reintentoHecho = false;

    // Lo que se dice por cada palabra visible (mismo índice que el render).
    const palabras = palabrasParaVoz(texto);
    if (!palabras.some((palabra) => palabra.trim())) return false;

    // La respuesta se narra por FRASES (una utterance por frase, todas en
    // cola). Cada onstart es un punto real de sincronización: el sombreado se
    // recoloca en la primera palabra de esa frase, así el desfase del
    // temporizador nunca se acumula más allá de una frase. Además evita el
    // corte de Chrome Android en utterances largas (~15 s).
    const finDeFrase = /[.?!…;:]$/;
    const frases = [];
    let inicioFrase = 0;
    palabras.forEach((palabra, i) => {
      const largo = i - inicioFrase + 1;
      const esUltima = i === palabras.length - 1;
      const corteNatural = finDeFrase.test(palabra) && largo >= 3;
      const corteComa = /,$/.test(palabra) && largo >= 14;
      if (esUltima || corteNatural || corteComa || largo >= 28) {
        frases.push({ desde: inicioFrase, hasta: i });
        inicioFrase = i + 1;
      }
    });
    // Una frase sin nada que decir (solo símbolos como "—") no dispara
    // onstart/onend en algunos navegadores y trabaría la lectura: se une a
    // la frase anterior (o a la siguiente si es la primera).
    const tieneVoz = ({ desde, hasta }) => palabras.slice(desde, hasta + 1).some((palabra) => palabra.trim());
    for (let k = frases.length - 1; k >= 0; k -= 1) {
      if (tieneVoz(frases[k]) || frases.length === 1) continue;
      if (k > 0) frases[k - 1].hasta = frases[k].hasta;
      else frases[k + 1].desde = frases[k].desde;
      frases.splice(k, 1);
    }
    // `texto`: lo que se dice en la frase. `inicios`: dónde empieza cada
    // palabra dentro de ese texto, para traducir el índice de carácter de
    // onboundary a la palabra visible.
    frases.forEach((frase) => {
      const hablado = palabras.slice(frase.desde, frase.hasta + 1);
      const inicios = [];
      let posicionTexto = 0;
      hablado.forEach((parte) => { inicios.push(posicionTexto); posicionTexto += parte.length + 1; });
      frase.texto = hablado.join(' ');
      frase.inicios = inicios;
    });

    // Sesión de lectura: si se cancela o empieza otra, las utterances viejas
    // dejan de tocar el estado.
    const sesion = { id: Date.now() };
    const esSesionActiva = () => utteranceEnCursoRef.current === sesion;

    const detenerTemporizador = () => {
      if (temporizadorGuiaRef.current) {
        clearTimeout(temporizadorGuiaRef.current);
        temporizadorGuiaRef.current = null;
      }
    };

    // Estimación base de la duración de cada palabra (voz es-ES). Solo es un
    // punto de partida: `escala` se recalibra con la duración real de cada
    // frase terminada, así se adapta a la velocidad del teléfono y de la voz.
    //
    // Una "palabra" visible puede sonar como varias: siglas que se deletrean
    // (MWD = "eme doble-uve de"), nombres de archivo (North-Services-...pdf),
    // códigos (TMXD1001) y números leídos dígito por dígito. Antes se medían
    // solo por letras y el sombreado se adelantaba a la voz en esos textos.
    const MS_LETRA = 1000 / (26 * rate);
    const duracionParte = (parte) => {
      const limpia = parte.replace(/[^\p{L}\p{N}]/gu, '');
      if (!limpia) return 0;
      // Número: un dígito suelto ("2", o cada dígito de un código largo) o
      // una cifra corta que se lee como palabra ("ciento setenta y cuatro").
      if (/^\d+$/.test(limpia)) return (limpia.length === 1 ? 260 : 120 + limpia.length * 230) / rate;
      // Letra suelta de un código: se dice su nombre ("eme", "cu", "hache").
      if (limpia.length === 1) return 260 / rate;
      const letras = limpia.replace(/\d/g, '');
      const digitos = limpia.length - letras.length;
      // Sigla: mayúsculas cortas o sin vocales (MWD, GPS, pdf): se deletrea.
      const esSigla = (/^[A-ZÑ]{2,5}$/.test(letras) && limpia === limpia.toUpperCase())
        || (letras.length > 1 && !/[aeiouáéíóúü]/i.test(letras));
      const msLetras = esSigla ? letras.length * 270 / rate : (letras.length + 2) * MS_LETRA;
      return msLetras + digitos * 260 / rate;
    };
    const duracionBase = (palabra) => {
      const partes = String(palabra).split(/[\s\-_./\\]+/).filter(Boolean);
      if (!partes.length) return 60; // símbolo que no se dice ("—")
      const total = partes.reduce((suma, parte) => suma + duracionParte(parte), 0)
        + Math.max(0, partes.length - 1) * 90; // pausa breve entre partes
      return Math.max(160, total);
    };
    const pausaInterna = (palabra) => {
      if (/[,;:]$/.test(palabra)) return 380;
      if (/\//.test(palabra)) return 220;
      return 0;
    };
    let escala = 1;
    let boundaryReal = false; // el navegador emite onboundary: se usa el índice real

    const sombrearFrase = (frase) => {
      detenerTemporizador();
      let posicion = frase.desde;
      setPalabraLeyendo(posicion);
      if (boundaryReal) return;
      const avanzar = () => {
        // Nunca se pasa de la última palabra de la frase: espera al onstart de
        // la siguiente para seguir.
        if (posicion >= frase.hasta) return;
        const palabra = palabras[posicion];
        temporizadorGuiaRef.current = setTimeout(() => {
          if (!esSesionActiva() || boundaryReal) return;
          posicion += 1;
          setPalabraLeyendo(posicion);
          avanzar();
        }, (duracionBase(palabra) + pausaInterna(palabra)) * escala);
      };
      avanzar();
    };

    const estimarFrase = (frase) => {
      let total = 0;
      for (let i = frase.desde; i <= frase.hasta; i += 1) {
        total += duracionBase(palabras[i]) + (i < frase.hasta ? pausaInterna(palabras[i]) : 0);
      }
      return total;
    };

    const terminar = () => {
      if (!esSesionActiva()) return;
      utteranceEnCursoRef.current = null;
      detenerTemporizador();
      setMensajeLeyendo(null);
      setPalabraLeyendo(null);
    };

    const vozElegida = elegirVozDelBot(sintesis.getVoices?.() || [])
      || elegirVozEspanolMasculina(sintesis.getVoices?.() || []);

    const construirUtterance = (frase, numero) => {
      const utterance = new SpeechSynthesisUtterance(frase.texto);
      utterance.lang = 'es-ES';
      utterance.rate = rate;
      utterance.pitch = rate;
      utterance.volume = 1;
      if (vozElegida) utterance.voice = vozElegida;

      let inicio = 0;
      utterance.onstart = () => {
        arranco = true;
        if (!esSesionActiva()) return;
        inicio = performance.now();
        if (numero === 0) setMensajeLeyendo(indice);
        sombrearFrase(frase);
      };
      // Cuando el navegador lo emite (PC, iOS y algunas voces Android) da el
      // índice real de la palabra dentro de la frase.
      utterance.onboundary = (event) => {
        if (event.name && event.name !== 'word') return;
        if (!esSesionActiva()) return;
        boundaryReal = true;
        detenerTemporizador();
        let local = 0;
        while (local + 1 < frase.inicios.length && frase.inicios[local + 1] <= event.charIndex) local += 1;
        setPalabraLeyendo(Math.min(frase.desde + local, frase.hasta));
      };
      utterance.onend = () => {
        if (!esSesionActiva()) return;
        // Recalibra con la duración real de la frase (media suavizada).
        if (inicio && !boundaryReal) {
          const real = performance.now() - inicio;
          const estimado = estimarFrase(frase);
          if (estimado > 0 && real > 150) {
            const ratio = Math.min(Math.max(real / estimado, 0.5), 2.5);
            escala = escala * 0.4 + ratio * 0.6;
          }
        }
        if (numero === frases.length - 1) terminar();
      };
      utterance.onerror = (event) => {
        // "interrupted"/"canceled" llegan al cancelar: no es un fallo real.
        if (event?.error === 'interrupted' || event?.error === 'canceled') return;
        terminar();
      };
      return utterance;
    };

    const encolarFrases = () => {
      frases.forEach((frase, numero) => sintesis.speak(construirUtterance(frase, numero)));
    };

    utteranceEnCursoRef.current = sesion;

    try {
      sintesis.resume?.();
      encolarFrases();
    } catch (error) {
      logDebug('No se pudo leer la respuesta en voz:', error);
      terminar();
      return false;
    }

    // Chromium a veces ignora speak() (cola atascada) y onstart nunca dispara;
    // se reintenta una sola vez volviendo a encolar las frases.
    setTimeout(() => {
      if (arranco || reintentoHecho || !esSesionActiva()) return;
      reintentoHecho = true;
      try {
        sintesis.cancel();
        setTimeout(() => {
          if (!esSesionActiva()) return;
          try {
            sintesis.resume?.();
            encolarFrases();
          } catch (errorReintento) {
            logDebug('No se pudo reintentar la lectura en voz:', errorReintento);
            terminar();
          }
        }, 40);
      } catch (error) {
        logDebug('No se pudo preparar el reintento de voz:', error);
      }
    }, 1200);

    return true;
  };

  // Lectura en voz directa: no consulta la preferencia del usuario, de modo
  // que el botón "Escuchar" de cada respuesta siempre funcione.
  const hablarTexto = (texto, indice = null) => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return false;
    if (!palabrasParaVoz(texto).some((palabra) => palabra.trim())) return false;
    const sintesis = window.speechSynthesis;

    try {
      sintesis.cancel();
    } catch {
      // ignorar
    }

    const voces = sintesis.getVoices?.() || [];
    if (voces.length === 0) {
      // Las voces cargan de forma asíncrona en algunos navegadores; se espera
      // al evento para no caer en la voz femenina por defecto.
      let ejecutado = false;
      const iniciar = () => {
        if (ejecutado) return;
        ejecutado = true;
        sintesis.removeEventListener?.('voiceschanged', iniciar);
        narrarTexto(texto, indice);
      };
      sintesis.addEventListener?.('voiceschanged', iniciar);
      setTimeout(iniciar, 700);
      return true;
    }

    return narrarTexto(texto, indice);
  };

  const detenerVoz = () => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignorar
    }
    utteranceEnCursoRef.current = null;
    if (temporizadorGuiaRef.current) {
      clearTimeout(temporizadorGuiaRef.current);
      temporizadorGuiaRef.current = null;
    }
    setMensajeLeyendo(null);
    setPalabraLeyendo(null);
  };

  // Desbloquea la síntesis de voz dentro del gesto del usuario (algunos
  // navegadores ignoran speak() si no se ha interactuado antes).
  const desbloquearVoz = () => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    try {
      const utterance = new SpeechSynthesisUtterance(' ');
      utterance.volume = 0;
      window.speechSynthesis.speak(utterance);
      window.speechSynthesis.cancel();
    } catch {
      // ignorar
    }
  };

  const reproducirVozRespuesta = (texto, indice = null) => {
    if (!vozRespuestaRef.current) return;
    hablarTexto(texto, indice);
  };

  const reproducirSonidoRespuesta = (textoParaLeer, indice = null) => {
    const contexto = contextoAudioRef.current;
    const puedeTimbrar = sonidoRespuestaRef.current
      && contexto
      && contexto.state !== 'closed';

    // La voz se lanza SIEMPRE, con o sin timbre. Cuando el timbre suena, la
    // lectura arranca un momento después para no solaparse con él; si el
    // AudioContext no está disponible (p. ej. respuesta lenta que dejó el
    // gesto caducado), se lee de inmediato.
    const arrancarLectura = () => reproducirVozRespuesta(textoParaLeer, indice);

    if (!puedeTimbrar) {
      arrancarLectura();
      return;
    }

    contexto.resume().then(() => {
      if (!sonidoRespuestaRef.current) {
        arrancarLectura();
        return;
      }
      const ahora = contexto.currentTime;
      let duracionTimbre = 0;
      [784, 1046].forEach((frecuencia, indiceTono) => {
        const inicio = ahora + indiceTono * 0.12;
        duracionTimbre = Math.max(duracionTimbre, (inicio - ahora) + 0.25);
        const oscilador = contexto.createOscillator();
        const volumen = contexto.createGain();
        oscilador.type = 'sine';
        oscilador.frequency.setValueAtTime(frecuencia, inicio);
        volumen.gain.setValueAtTime(0.0001, inicio);
        volumen.gain.exponentialRampToValueAtTime(0.09, inicio + 0.025);
        volumen.gain.exponentialRampToValueAtTime(0.0001, inicio + 0.24);
        oscilador.connect(volumen);
        volumen.connect(contexto.destination);
        oscilador.start(inicio);
        oscilador.stop(inicio + 0.25);
      });
      // Se espera a que termine el timbre y un pequeño margen antes de leer,
      // para que la voz no se mezcle con el sonido de "respuesta lista".
      setTimeout(arrancarLectura, Math.max(duracionTimbre * 1000 + 60, 60));
    }).catch((error) => {
      logDebug('No se pudo reproducir el sonido de respuesta:', error);
      arrancarLectura();
    });
  };

  // Persistencia del historial por usuario
  const claveHistorial = `chat_historial_${uid || 'anonimo'}`;

  useEffect(() => {
    try {
      const guardado = localStorage.getItem(claveHistorial);
      if (guardado) {
        const datos = JSON.parse(guardado);
        if (Array.isArray(datos)) setHistorial(datos);
      }
    } catch {
      // Historial previo inválido; se ignora y se empieza vacío.
    }
  }, [claveHistorial]);

  const guardarHistorialPendienteRef = useRef(null);
  useEffect(() => {
    const guardar = () => {
      guardarHistorialPendienteRef.current = null;
      try {
        if (historial.length === 0) {
          localStorage.removeItem(claveHistorial);
          return;
        }
        const completo = historial
          .filter((mensaje) => mensaje.emisor !== 'bot' || mensaje.texto)
          .slice(-MAX_HISTORIAL_GUARDADO);
        localStorage.setItem(claveHistorial, JSON.stringify(completo));
      } catch {
        // Almacenamiento no disponible; el chat sigue funcionando sin guardar.
      }
    };
    guardarHistorialPendienteRef.current = guardar;
    const temporizador = setTimeout(guardar, ESPERA_GUARDADO_MS);
    return () => clearTimeout(temporizador);
  }, [historial, claveHistorial]);

  // Al cerrar el chat o la pestaña no se pierde el último cambio pendiente.
  useEffect(() => {
    const guardarYa = () => guardarHistorialPendienteRef.current?.();
    window.addEventListener('pagehide', guardarYa);
    return () => {
      window.removeEventListener('pagehide', guardarYa);
      guardarYa();
    };
  }, []);

  // Scroll automático al final (solo si el usuario no está leyendo arriba)
  const contenedorChatRef = useRef(null);
  const cercaDelFinalRef = useRef(true);

  const manejarScrollChat = () => {
    const contenedor = contenedorChatRef.current;
    if (!contenedor) return;
    const distanciaAlFinal = contenedor.scrollHeight - contenedor.scrollTop - contenedor.clientHeight;
    cercaDelFinalRef.current = distanciaAlFinal < 80;
  };

  useEffect(() => {
    const contenedor = contenedorChatRef.current;
    if (!contenedor) return;
    if (cercaDelFinalRef.current) contenedor.scrollTop = contenedor.scrollHeight;
  }, [historial]);

  // Sigue la palabra que se está leyendo: mientras la guía marca la palabra
  // activa, el chat baja (o sube) solo para mantenerla visible, sin usar la
  // rueda del mouse.
  useEffect(() => {
    if (mensajeLeyendo === null || palabraLeyendo === null) return;
    const contenedor = contenedorChatRef.current;
    if (!contenedor) return;
    const marca = contenedor.querySelector('.chat-guia-palabra');
    if (!marca) return;

    const caja = contenedor.getBoundingClientRect();
    const zona = marca.getBoundingClientRect();
    const margenSuperior = caja.top + caja.height * 0.25;
    const margenInferior = caja.bottom - caja.height * 0.3;
    if (zona.top < margenSuperior || zona.bottom > margenInferior) {
      const destino = contenedor.scrollTop + (zona.top - caja.top) - contenedor.clientHeight * 0.45;
      contenedor.scrollTo({ top: Math.max(0, destino), behavior: 'smooth' });
    }
  }, [mensajeLeyendo, palabraLeyendo]);

  // Descarga de fuentes (archivos adjuntos), con aviso y barra de avance.
  const descargarFuente = (ruta, etiqueta) => descargarArchivo({ ruta, token, nombre: etiqueta });

  // =========================================================================
  // Envío de mensaje + stream SSE
  // =========================================================================
  const manejarEnvio = async (e) => {
    e.preventDefault();
    const textoConsulta = pregunta;

    logDebug('====================================');
    logDebug('manejarEnvio() EJECUTADO');
    logDebug('Pregunta actual:', textoConsulta);
    logDebug('====================================');

    if (!textoConsulta.trim()) {
      logDebug('Pregunta vacía, se ignora.');
      return;
    }

    if (cargando) {
      logDebug('Ya existe una consulta en proceso, se ignora.');
      return;
    }

    const consultaUsuario = textoConsulta.trim();
    logDebug('Consulta enviada:', consultaUsuario);

    setPregunta('');
    setCargando(true);
    habilitarAudioParaRespuesta();

    // Se guarda el instante de envío para la hora de la pregunta y, como
    // respaldo, para calcular la duración si el backend no envía métricas.
    const inicioConsulta = Date.now();

    setHistorial((prev) => {
      indiceBotAutoRef.current = prev.length + 1;
      return [
        ...prev,
        {
          emisor: 'usuario',
          texto: consultaUsuario,
          creadoEn: inicioConsulta,
        },
        {
          emisor: 'bot',
          texto: '',
          fuentes: [],
          metricas: null,
          creadoEn: inicioConsulta,
          finalizadoEn: null,
        },
      ];
    });

    const controlador = new AbortController();
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = controlador;

    // Los tokens llegan en rachas muy cortas. Se agrupan y se vuelcan una vez
    // por frame: el texto se ve igual de fluido pero React repinta mucho menos.
    let textoPendiente = '';
    let framePendiente = null;

    const cancelarVolcado = () => {
      if (framePendiente !== null) {
        cancelAnimationFrame(framePendiente);
        framePendiente = null;
      }
    };

    try {
      logDebug('Enviando POST a:', `${API_URL}/api/chat`);
      logDebug('Token disponible:', token ? 'SÍ' : 'NO');

      const res = await fetch(
        `${API_URL}/api/chat`,
        {
          method: 'POST',
          signal: controlador.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            pregunta: consultaUsuario,
            contextoConversacion: historial
              .filter((mensaje) => mensaje.emisor === 'usuario' && mensaje.texto)
              .slice(-6)
              .map((mensaje) => mensaje.texto),
          }),
        }
      );

      logDebug('====================================');
      logDebug('RESPUESTA HTTP RECIBIDA');
      logDebug('Status:', res.status);
      logDebug('Status Text:', res.statusText);
      logDebug('Content-Type:', res.headers.get('content-type'));
      logDebug('====================================');

      if (!res.ok) {
        let mensaje = `Error HTTP ${res.status}`;

        try {
          const errorData = await res.json();

          console.error(
            '[CHATBOT] Error JSON del backend:',
            errorData
          );

          if (errorData.error) {
            mensaje = errorData.error;
          }
        } catch (errorJSON) {
          console.warn(
            '[CHATBOT] No se pudo leer JSON del error:',
            errorJSON
          );
        }

        throw new Error(mensaje);
      }

      if (!res.body) {
        console.error('[CHATBOT] res.body NO EXISTE');
        throw new Error('El servidor no devolvió un stream de respuesta.');
      }

      logDebug('res.body existe correctamente.');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let respuestaConError = false;
      let sonidoReproducido = false;
      let textoAcumulado = '';

      // Mutación del último mensaje del bot en el historial
      const actualizarUltimoBot = (callback) => {
        setHistorial((prev) => {
          if (prev.length === 0) return prev;

          const nuevoHistorial = [...prev];
          const ultimoIndex = nuevoHistorial.length - 1;
          const ultimo = nuevoHistorial[ultimoIndex];

          if (ultimo.emisor !== 'bot') {
            console.warn('[CHATBOT] El último mensaje no es del bot');
            return prev;
          }

          nuevoHistorial[ultimoIndex] = callback(ultimo);
          return nuevoHistorial;
        });
      };

      // Identificador anónimo de esta consulta, para su valoración.
      const consultaId = res.headers.get('X-Consulta-Id');
      if (consultaId) {
        actualizarUltimoBot((ultimo) => ({ ...ultimo, consultaId }));
      }

      const volcarTextoPendiente = () => {
        framePendiente = null;
        if (!textoPendiente) return;
        const fragmento = textoPendiente;
        textoPendiente = '';
        actualizarUltimoBot((ultimo) => ({
          ...ultimo,
          texto: ultimo.texto + fragmento,
        }));
      };

      const encolarTexto = (fragmento) => {
        if (!fragmento) return;
        textoPendiente += fragmento;
        if (framePendiente === null) {
          framePendiente = requestAnimationFrame(volcarTextoPendiente);
        }
      };

      // Procesa UN evento SSE ya parseado (separado por \n\n)
      const procesarEvento = (evento) => {
        const lineas = evento.split(/\r?\n/);

        for (const linea of lineas) {
          const lineaLimpia = linea.trim();
          if (!lineaLimpia.startsWith('data:')) continue;

          const contenido = lineaLimpia.substring(5).trim();
          if (!contenido) continue;

          let data;
          try {
            data = JSON.parse(contenido);
          } catch (error) {
            console.error('[CHATBOT] ERROR PARSEANDO JSON SSE:', error);
            console.error('[CHATBOT] Contenido problemático:', contenido);
            continue;
          }

          logDebug('Evento SSE tipo:', data.tipo);

          // --- TEXTO ---------------------------------------------------------
          if (data.tipo === 'texto') {
            textoAcumulado += data.texto || '';
            encolarTexto(data.texto || '');
          }

          // --- REINICIAR TEXTO ----------------------------------------------
          if (data.tipo === 'texto_reset') {
            logDebug('TEXTO_RESET: limpiando respuesta parcial.');
            textoAcumulado = '';
            textoPendiente = '';
            cancelarVolcado();
            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              texto: '',
            }));
          }

          // --- FUENTES -------------------------------------------------------
          if (data.tipo === 'fuentes') {
            logDebug('FUENTES RECIBIDAS:', data.fuentes);
            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              fuentes: data.fuentes || [],
            }));
          }

          // --- RECOMENDACIÓN DE CLAUDE -------------------------------------
          if (data.tipo === 'sugerencia_claude') {
            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              sugerenciaClaude: data.enlaces || null,
            }));
          }

          // --- MÉTRICAS ------------------------------------------------------
          if (data.tipo === 'metricas') {
            logDebug('MÉTRICAS RECIBIDAS:', data.metricas);
            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              metricas: data.metricas || null,
            }));
          }

          // --- ERROR (evento tipificado) ------------------------------------
          if (data.tipo === 'error') {
            respuestaConError = true;
            console.error(
              '[CHATBOT] ERROR ENVIADO POR BACKEND:',
              data.error
            );

            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              conError: true,
              texto:
                data.error ||
                'Ocurrió un error al procesar la consulta.',
            }));
          }

          // --- FIN -----------------------------------------------------------
          if (data.tipo === 'fin') {
            logDebug('EVENTO FIN RECIBIDO');
            cancelarVolcado();
            volcarTextoPendiente();
            actualizarUltimoBot((ultimo) => ({
              ...ultimo,
              finalizadoEn: ultimo.finalizadoEn || Date.now(),
              duracionMs:
                ultimo.metricas?.totalMs ??
                (Date.now() - (ultimo.creadoEn || inicioConsulta)),
            }));
            if (!respuestaConError && !sonidoReproducido) {
              sonidoReproducido = true;
              reproducirSonidoRespuesta(textoAcumulado, indiceBotAutoRef.current);
            }
            setCargando(false);
          }
        }
      };

      logDebug('INICIANDO LECTURA DEL STREAM');

      while (true) {
        const { value, done } = await reader.read();

        // Stream terminado
        if (done) {
          logDebug('STREAM TERMINADO');
          break;
        }

        // Decodificar chunk
        const textoRecibido = decoder.decode(value, { stream: true });
        buffer += textoRecibido;

        // Separar eventos SSE
        const eventos = buffer.split(/\r?\n\r?\n/);
        buffer = eventos.pop() || '';

        for (const evento of eventos) {
          if (evento.trim()) procesarEvento(evento);
        }
      }

      // Decodificar resto del buffer que haya quedado colgado
      buffer += decoder.decode();

      if (buffer.trim()) {
        logDebug('BUFFER FINAL:', buffer);
        procesarEvento(buffer);
      }

      cancelarVolcado();
      volcarTextoPendiente();

      // Algunas rutas del backend cierran el stream sin evento "fin"
      // (p. ej. consultas fuera de alcance). La respuesta ya está completa,
      // así que se marca la hora aquí para no dejar el mensaje sin ella.
      actualizarUltimoBot((ultimo) => {
        if (ultimo.finalizadoEn) return ultimo;
        return {
          ...ultimo,
          finalizadoEn: Date.now(),
          duracionMs:
            ultimo.metricas?.totalMs ??
            (Date.now() - (ultimo.creadoEn || inicioConsulta)),
        };
      });

      // Algunas rutas del backend envían su respuesta sin evento "fin"
      // (p. ej. consultas fuera de alcance). Si terminó el stream y hay
      // texto, se lanza la lectura en voz aunque no haya llegado "fin".
      if (!respuestaConError && !sonidoReproducido && textoAcumulado) {
        sonidoReproducido = true;
        reproducirSonidoRespuesta(textoAcumulado, indiceBotAutoRef.current);
      }

      logDebug('====================================');
      logDebug('CONSULTA TERMINADA CORRECTAMENTE');
      logDebug('====================================');

      setCargando(false);
    } catch (error) {
      cancelarVolcado();

      if (error?.name === 'AbortError') {
        logDebug('Consulta cancelada por el navegador.');
        setCargando(false);
        return;
      }

      // ERROR REAL: sí se debe imprimir en producción para trazabilidad
      console.error('====================================');
      console.error('[CHATBOT] ERROR REAL');
      console.error('[CHATBOT] Nombre:', error?.name);
      console.error('[CHATBOT] Mensaje:', error?.message);
      console.error('[CHATBOT] Error:', error);
      console.error('[CHATBOT] Stack:', error?.stack);
      console.error('====================================');

      setHistorial((prev) => {
        if (prev.length === 0) return prev;

        const nuevoHistorial = [...prev];
        const ultimoIndex = nuevoHistorial.length - 1;
        const ultimo = nuevoHistorial[ultimoIndex];

        if (ultimo.emisor === 'bot') {
          nuevoHistorial[ultimoIndex] = {
            ...ultimo,
            conError: true,
            texto:
              `Error: ${
                error?.message ||
                'No se pudo conectar con el servidor.'
              }`,
            finalizadoEn: ultimo.finalizadoEn || Date.now(),
            duracionMs:
              ultimo.metricas?.totalMs ??
              (Date.now() - (ultimo.creadoEn || inicioConsulta)),
          };
        }

        return nuevoHistorial;
      });

      setCargando(false);
    } finally {
      if (abortRef.current === controlador) abortRef.current = null;
    }
  };

  // Limpiar historial (solo cuando no hay request en vuelo)
  const limpiarChat = () => {
    if (cargando) return;
    setHistorial([]);
  };

  // Descarga la conversación actual como un archivo de texto: el usuario se
  // lleva el chat completo (preguntas, respuestas y enlaces de las fuentes).
  const descargarChat = () => {
    if (cargando || !historial.length) return;

    const fecha = new Date();
    const dosDigitos = (n) => String(n).padStart(2, '0');
    // Nombre legible: Chat_North_Services_AI_15-12-2026_19-52.txt (día-mes-año
    // y hora-minuto; los ":" no se permiten en nombres de archivo de Windows).
    const marca = `${dosDigitos(fecha.getDate())}-${dosDigitos(fecha.getMonth() + 1)}-${fecha.getFullYear()}_${dosDigitos(fecha.getHours())}-${dosDigitos(fecha.getMinutes())}`;

    const lineas = [
      'Conversación con el Asistente Virtual IA - North Services',
      `Fecha de descarga: ${fecha.toLocaleString('es-PE', { timeZone: 'America/Lima' })}`,
      '='.repeat(60),
      '',
    ];

    historial.forEach((mensaje) => {
      // En el archivo descargado se usa el nombre real del usuario en lugar
      // de "Tú": el TXT puede compartirse y debe identificar quién preguntó.
      const autor = mensaje.emisor === 'usuario'
        ? (nombreUsuario || 'Tú')
        : 'Asistente North Services';

      // La hora de la pregunta es la de envío y la de la respuesta es la de
      // finalización. La duración solo tiene sentido en las respuestas.
      const marcaHora = mensaje.emisor === 'usuario'
        ? mensaje.creadoEn
        : (mensaje.finalizadoEn || mensaje.creadoEn);
      const hora = formatearHoraMensaje(marcaHora);
      const duracion = mensaje.emisor === 'bot'
        ? formatearDuracionRespuesta(mensaje.metricas?.totalMs ?? mensaje.duracionMs)
        : '';
      const sufijoTiempo = hora
        ? ` [${hora}${duracion ? ` · ${duracion}` : ''}]`
        : '';

      lineas.push(`${autor}${sufijoTiempo}:`);
      lineas.push(mensaje.texto ? limpiarFormatoRespuesta(mensaje.texto) : '(sin contenido)');

      const descargas = (mensaje.fuentes || [])
        .flatMap((fuente) => fuente.descargas || [])
        .filter((descarga, indice, lista) => lista.findIndex((item) => item.ruta === descarga.ruta) === indice);

      if (descargas.length) {
        lineas.push('');
        lineas.push('Documentos relacionados:');
        descargas.forEach((descarga) => lineas.push(`- ${descarga.etiqueta || descarga.ruta}`));
      }

      lineas.push('');
      lineas.push('-'.repeat(60));
      lineas.push('');
    });

    const blob = new Blob(['\uFEFF', lineas.join('\r\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = `Chat_North_Services_AI_${marca}.txt`;
    document.body.appendChild(enlace);
    enlace.click();
    document.body.removeChild(enlace);
    URL.revokeObjectURL(url);
  };

  // =========================================================================
  // Render
  // =========================================================================
  return (
    <div className="chatbot-shell">
      <div className="chatbot-toolbar">
          <div className="chatbot-toolbar__left">
            <button
              type="button"
              className={`chatbot-tool-button chatbot-tool-button--compact${sonidoRespuesta ? ' is-active' : ''}`}
              onClick={() => {
                const siguiente = !sonidoRespuesta;
                setSonidoRespuesta(siguiente);
                sonidoRespuestaRef.current = siguiente;
              }}
              aria-pressed={sonidoRespuesta}
              title={sonidoRespuesta ? 'Desactivar sonido al terminar la respuesta' : 'Activar sonido al terminar la respuesta'}
            >
              {sonidoRespuesta ? <FiVolume2 aria-hidden="true" /> : <FiVolumeX aria-hidden="true" />}
            </button>
            <button
              type="button"
              className={`chatbot-tool-button chatbot-tool-button--compact${vozRespuesta ? ' is-active' : ''}`}
              onClick={() => {
                const siguiente = !vozRespuesta;
                setVozRespuesta(siguiente);
                vozRespuestaRef.current = siguiente;
                if (siguiente) {
                  desbloquearVoz();
                  // No leer automáticamente al activar para evitar repeticiones molestas.
                } else {
                  detenerVoz();
                }
              }}
              aria-pressed={vozRespuesta}
              title={vozRespuesta ? 'Desactivar lectura en voz' : 'Activar lectura en voz'}
            >
              {vozRespuesta ? <MdHeadset aria-hidden="true" /> : <MdHeadsetOff aria-hidden="true" />}
            </button>
          {historial.length > 0 && (
            <button
              type="button"
              className="chatbot-tool-button chatbot-tool-button--clear"
              onClick={limpiarChat}
              disabled={cargando}
              title="Borrar la conversación actual"
            >
              <FiTrash2 aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="chatbot-toolbar__right">
          <div className="chatbot-config" ref={configRef}>
              <button
                type="button"
                className={`chatbot-tool-button chatbot-tool-button--compact${configAbierta ? ' is-active' : ''}`}
                onClick={() => setConfigAbierta((abierta) => !abierta)}
                aria-expanded={configAbierta}
                aria-haspopup="true"
                title="Configuración del asistente"
              >
                <FiSettings aria-hidden="true" />
              </button>
              {configAbierta && (
                <div className="chatbot-config__menu" role="dialog" aria-label="Configuración del asistente">
                  <span className="chatbot-config__titulo">Configuración</span>
                  <label className="chatbot-config__opcion">
                    <span>
                      <strong>Valorar respuestas</strong>
                      <small>Muestra los botones útil / no útil para ayudar a mejorar el asistente. Es anónimo.</small>
                    </span>
                    <input
                      type="checkbox"
                      className="chatbot-config__switch"
                      checked={valorarRespuestas}
                      onChange={(e) => cambiarValorarRespuestas(e.target.checked)}
                    />
                  </label>
                  {onCambiarAvisos && (
                  <label className="chatbot-config__opcion">
                    <span>
                      <strong>Avisos de ayuda</strong>
                      <small>Mensajes periódicos sobre lo que puede hacer el asistente.</small>
                    </span>
                    <input
                      type="checkbox"
                      className="chatbot-config__switch"
                      checked={avisosActivos}
                      onChange={(e) => onCambiarAvisos(e.target.checked)}
                    />
                  </label>
                  )}
                </div>
              )}
            </div>
          {historial.length > 0 && (
            <button
              type="button"
              className="chatbot-tool-button chatbot-tool-button--download"
              onClick={descargarChat}
              disabled={cargando}
              title={cargando
                ? 'Espera a que termine la respuesta para descargar el chat'
                : 'Descargar esta conversación como archivo de texto'}
            >
              <FiDownload aria-hidden="true" /> Chat
            </button>
          )}
        </div>
      </div>

      {/* Área del chat */}
      <div
        className="chatbot-conversation"
        ref={contenedorChatRef}
        onScroll={manejarScrollChat}
        style={{
          border: '1px solid var(--color-border-strong)',
          borderRadius: '8px',
          padding: '15px',
          overflowY: 'auto',
          background: 'var(--color-surface-soft)',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          boxSizing: 'border-box',
        }}
      >
        {/* Chat vacío */}
        {historial.length === 0 && (
          <div
            style={{
              color: 'var(--color-text-subtle)',
              textAlign: 'center',
              marginTop: '190px',
            }}
          >
            <div
              style={{
                fontSize: '16px',
                fontWeight: 600,
                color: 'var(--color-text-muted)',
                marginBottom: '6px',
              }}
            >
              North Services AI Assistant
            </div>
          </div>
        )}

        {/* Mensajes */}
        {historial.map((msg, i) => {
          const esUsuario = msg.emisor === 'usuario';
          const conEscucha = !esUsuario && Boolean(msg.texto);
          const marcaHora = esUsuario
            ? msg.creadoEn
            : msg.finalizadoEn;
          const horaMensaje = formatearHoraMensaje(marcaHora);
          const duracionRespuesta = !esUsuario
            ? formatearDuracionRespuesta(msg.metricas?.totalMs ?? msg.duracionMs)
            : '';
          const valorable = valorarRespuestas && conEscucha && Boolean(msg.consultaId) && Boolean(msg.finalizadoEn) && !msg.conError;
          const voto = msg.valoracion?.valor || null;

          return (
            <div
              key={i}
              className="chat-message-row"
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: esUsuario ? 'flex-end' : 'flex-start',
              }}
            >
              <div
                className={`chat-message-bubble${esUsuario ? ' chat-message-bubble--user' : ''}`}
                style={{
                  background:
                    esUsuario ? '#DD2226' : 'var(--color-surface)',
                  color:
                    esUsuario ? '#ffffff' : 'var(--color-text-main)',
                  padding: '10px 13px',
                  borderRadius:
                    esUsuario
                      ? '12px 12px 3px 12px'
                      : '12px 12px 12px 3px',
                  lineHeight: 1.55,
                  fontSize: '14px',
                  // Las respuestas del bot se pintan con bloques (párrafos y
                  // listas); el texto plano del usuario y la guía de lectura
                  // conservan los saltos de línea originales.
                  whiteSpace: esUsuario ? 'pre-wrap' : 'normal',
                  border:
                    esUsuario ? 'none' : '1px solid var(--color-border)',
                  boxShadow:
                    esUsuario
                      ? 'none'
                      : '0 1px 2px rgba(0,0,0,0.04)',
                }}
              >
                {msg.texto ? (
                  esUsuario
                    ? renderizarTextoEnriquecido(msg.texto, true)
                    : <RespuestaBot texto={msg.texto} palabraGuia={mensajeLeyendo === i ? palabraLeyendo : null} />
                ) : (
                  <span
                    style={{
                      color: 'var(--color-text-muted)',
                      fontStyle: 'italic',
                    }}
                  >
                    Generando respuesta...
                  </span>
                )}

                {conEscucha && (
                  // Pie integrado en la respuesta (no flotante): ocupa su
                  // propia fila, así nunca queda texto detrás del botón.
                  <div className="chat-respuesta-acciones">
                    <button
                      type="button"
                      className={`chatbot-btn-escuchar${mensajeLeyendo === i ? ' is-active' : ''}`}
                      onClick={() => {
                        if (mensajeLeyendo === i) {
                          detenerVoz();
                        } else {
                          hablarTexto(msg.texto, i);
                        }
                      }}
                      aria-pressed={mensajeLeyendo === i}
                      title={mensajeLeyendo === i ? 'Detener lectura' : 'Escuchar respuesta'}
                    >
                      {mensajeLeyendo === i ? <MdStop aria-hidden="true" /> : <MdVolumeUp aria-hidden="true" />}
                      <span>{mensajeLeyendo === i ? 'Detener' : 'Escuchar'}</span>
                    </button>

                    <button
                      type="button"
                      className={`chatbot-btn-escuchar chatbot-btn-copiar${mensajeCopiado === i ? ' is-copiado' : ''}`}
                      onClick={() => copiarRespuesta(msg.texto, i)}
                      title="Copiar respuesta"
                    >
                      {mensajeCopiado === i ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
                      <span>{mensajeCopiado === i ? 'Copiado' : 'Copiar'}</span>
                    </button>

                    {valorable && (
                      <div className="chat-valoracion" role="group" aria-label="¿Te sirvió esta respuesta?">
                        <button
                          type="button"
                          className={`chat-valoracion__boton chat-valoracion__boton--util${voto === 'like' ? ' is-like' : ''}`}
                          onClick={() => valorarRespuesta(i, voto === 'like' ? null : 'like')}
                          aria-pressed={voto === 'like'}
                          aria-label="Buena respuesta"
                          title={voto === 'like' ? 'Quitar valoración' : 'Buena respuesta'}
                        >
                          {voto === 'like' ? <MdThumbUp aria-hidden="true" /> : <MdOutlineThumbUp aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          className={`chat-valoracion__boton chat-valoracion__boton--no-util${voto === 'dislike' ? ' is-dislike' : ''}`}
                          onClick={() => valorarRespuesta(i, voto === 'dislike' ? null : 'dislike')}
                          aria-pressed={voto === 'dislike'}
                          aria-label="Mala respuesta"
                          title={voto === 'dislike' ? 'Quitar valoración' : 'Mala respuesta'}
                        >
                          {voto === 'dislike' ? <MdThumbDown aria-hidden="true" /> : <MdOutlineThumbDown aria-hidden="true" />}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {valorable && voto === 'like' && (
                  <p className="chat-valoracion__gracias">Gracias, tu valoración ayuda a mejorar el asistente.</p>
                )}

                {valorable && voto === 'dislike' && (
                  <div className="chat-valoracion__motivos">
                    <span>¿Qué falló?</span>
                    {MOTIVOS_DISLIKE.map(({ id, etiqueta }) => (
                      <button
                        type="button"
                        key={id}
                        className={`chat-valoracion__motivo${msg.valoracion?.motivo === id ? ' is-activo' : ''}`}
                        aria-pressed={msg.valoracion?.motivo === id}
                        onClick={() => valorarRespuesta(i, 'dislike', msg.valoracion?.motivo === id ? null : id)}
                      >
                        {etiqueta}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {!esUsuario &&
                msg.fuentes
                  ?.flatMap((fuente) => fuente.descargas || [])
                  .filter(
                    (descarga, indice, lista) =>
                      lista.findIndex((item) => item.ruta === descarga.ruta) ===
                      indice
                  )
                  .map((descarga) => (
                    <button
                      type="button"
                      key={descarga.ruta}
                      onClick={() =>
                        descargarFuente(descarga.ruta, descarga.etiqueta)
                      }
                      style={{
                        marginTop: 8,
                        marginRight: 8,
                        border: 'none',
                        borderRadius: 5,
                        padding: '7px 10px',
                        background: '#DD2226',
                        color: '#fff',
                        cursor: 'pointer',
                        fontWeight: 600,
                      }}
                    >
                      {descarga.etiqueta}
                    </button>
                  ))}

              {/* Pregunta que exige un análisis que el asistente no hace
                  (diagnóstico cruzando datos, comparar archivos, revisar
                  imágenes o logs): se recomienda Claude, de la cuenta Team. */}
              {!esUsuario && msg.sugerenciaClaude && (
                <div className="chat-sugerencia-claude" role="note">
                  <strong>Esta consulta necesita un análisis más profundo</strong>
                  <p>
                    Para trabajos que impliquen analizar grandes cantidades de información, interpretar
                    datos, elaborar reportes detallados, revisar documentos técnicos o analizar imágenes,
                    utiliza la cuenta Team de la empresa.
                  </p>
                  <div className="chat-sugerencia-claude__acciones">
                    <a
                      href={msg.sugerenciaClaude.chat}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="chat-sugerencia-claude__boton chat-sugerencia-claude__boton--principal"
                    >
                      <FiExternalLink aria-hidden="true" /> Abrir Claude en el navegador
                    </a>
                    <a
                      href={msg.sugerenciaClaude.escritorio}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="chat-sugerencia-claude__boton"
                    >
                      <FiDownload aria-hidden="true" /> Descargar Claude para Windows
                    </a>
                  </div>
                </div>
              )}

              <div className="chat-message-pie">
              {esUsuario && msg.texto && (
                <button
                  type="button"
                  className={`chat-editar-pregunta${mensajeCopiado === i ? ' is-copiado' : ''}`}
                  onClick={() => copiarRespuesta(msg.texto, i)}
                  title="Copiar pregunta"
                  aria-live="polite"
                >
                  {mensajeCopiado === i ? <FiCheck aria-hidden="true" /> : <FiCopy aria-hidden="true" />}
                  <span>{mensajeCopiado === i ? 'Copiado al portapapeles' : 'Copiar'}</span>
                </button>
              )}

              {horaMensaje && (
                <time
                  className="chat-message-hora"
                  dateTime={new Date(marcaHora).toISOString()}
                  title={
                    esUsuario
                      ? `Pregunta enviada a las ${horaMensaje}`
                      : `Respuesta generada a las ${horaMensaje}`
                  }
                >
                  {horaMensaje}
                  {duracionRespuesta ? ` · ${duracionRespuesta}` : ''}
                </time>
              )}
              </div>
            </div>
          );
        })}

        {/* Procesando */}
        {cargando && (
          <div
            style={{
              alignSelf: 'flex-start',
              color: 'var(--color-text-muted)',
              fontSize: '13px',
              paddingLeft: '4px',
            }}
          />
        )}
      </div>

      {/* Formulario */}
      <form className="chatbot-input-form" onSubmit={manejarEnvio}>
        <input
          className="chat-message-input"
          type="text"
          value={pregunta}
          onChange={(e) => setPregunta(e.target.value)}
          placeholder="Haz una pregunta sobre los manuales técnicos..."
          disabled={cargando}
          style={{
            flex: 1,
            padding: '11px 12px',
            border: '1px solid var(--color-border-strong)',
            borderRadius: '6px',
            outline: 'none',
            fontSize: '14px',
            color: 'var(--color-text-main)',
            boxSizing: 'border-box',
            background: cargando ? 'var(--color-surface-soft)' : 'var(--color-surface)',
          }}
        />

        <button
          className="chatbot-submit"
          type="submit"
          disabled={cargando || !pregunta.trim()}
          style={{
            padding: '10px 18px',
            background:
              cargando || !pregunta.trim() ? '#B5181C' : '#DD2226',
            color: '#fff',
            border: 'none',
            borderRadius: '6px',
            cursor:
              cargando || !pregunta.trim() ? 'not-allowed' : 'pointer',
            fontWeight: 600,
          }}
        >
          {cargando ? 'Generando...' : 'Enviar'}
        </button>
      </form>
    </div>
  );
}
