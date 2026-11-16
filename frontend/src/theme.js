const CLAVE_TEMA = 'ns-theme';
const EVENTO_TEMA = 'ns-theme-change';

export const TEMA_CLARO = 'light';
export const TEMA_OSCURO = 'dark';

const esTemaValido = (valor) => valor === TEMA_CLARO || valor === TEMA_OSCURO;

/** Preferencia guardada por el usuario, o null si nunca eligió. */
export function obtenerTemaGuardado() {
  try {
    const guardado = localStorage.getItem(CLAVE_TEMA);
    return esTemaValido(guardado) ? guardado : null;
  } catch {
    return null;
  }
}

/** Tema efectivo actual del documento. */
export function obtenerTemaActual() {
  if (typeof document === 'undefined') return TEMA_CLARO;
  const actual = document.documentElement.getAttribute('data-theme');
  return esTemaValido(actual) ? actual : TEMA_CLARO;
}

function aplicaTema(tema) {
  const resuelto = esTemaValido(tema) ? tema : TEMA_CLARO;
  document.documentElement.setAttribute('data-theme', resuelto);
  document.documentElement.style.colorScheme = resuelto;
  return resuelto;
}

/** Aplica y persiste el tema, y notifica a los componentes suscritos. */
export function establecerTema(tema) {
  const resuelto = aplicaTema(tema);
  try {
    localStorage.setItem(CLAVE_TEMA, resuelto);
  } catch {
    /* almacenamiento no disponible: el tema solo dura la sesión */
  }
  window.dispatchEvent(new CustomEvent(EVENTO_TEMA, { detail: resuelto }));
  return resuelto;
}

export function alternarTema() {
  return establecerTema(obtenerTemaActual() === TEMA_OSCURO ? TEMA_CLARO : TEMA_OSCURO);
}

export function suscribirTema(callback) {
  const manejaCambio = (event) => callback(event.detail);
  window.addEventListener(EVENTO_TEMA, manejaCambio);
  return () => window.removeEventListener(EVENTO_TEMA, manejaCambio);
}

/**
 * Se ejecuta una sola vez al arrancar. Si el usuario nunca eligió, sigue la
 * preferencia del sistema y se mantiene sincronizado mientras no elija.
 */
export function iniciarTema() {
  const guardado = obtenerTemaGuardado();
  if (guardado) {
    aplicaTema(guardado);
    return;
  }

  const prefiereOscuro = window.matchMedia?.('(prefers-color-scheme: dark)');
  aplicaTema(prefiereOscuro?.matches ? TEMA_OSCURO : TEMA_CLARO);

  prefiereOscuro?.addEventListener?.('change', (event) => {
    if (obtenerTemaGuardado()) return;
    aplicaTema(event.matches ? TEMA_OSCURO : TEMA_CLARO);
  });
}
