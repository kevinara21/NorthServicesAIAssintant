'use strict';

// Claves de Google Gemini configuradas (principal y respaldo). Una clave que
// empieza por "sk-" es de OpenAI y se descarta.
function esClaveOpenAI(clave) {
  return /^sk-/.test(String(clave || '').trim());
}

function obtenerClavesGemini() {
  return [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_FALLBACK]
    .filter(Boolean)
    .filter((clave) => !esClaveOpenAI(clave));
}

module.exports = { obtenerClavesGemini };
