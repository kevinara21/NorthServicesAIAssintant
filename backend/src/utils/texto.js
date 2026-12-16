'use strict';

// Utilidades compartidas por los servicios. Antes cada servicio tenía su
// propia copia (con pequeñas diferencias entre ellas).

const crypto = require('node:crypto');

function hashContenido(texto) {
  return crypto.createHash('sha256').update(String(texto ?? '')).digest('hex');
}

function escaparRegex(texto) {
  return String(texto ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Similitud coseno entre dos vectores (0 si alguno está vacío o es nulo).
function similitudCoseno(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  let producto = 0;
  let normaA = 0;
  let normaB = 0;
  const largo = Math.min(a.length, b.length);
  for (let i = 0; i < largo; i += 1) {
    producto += a[i] * b[i];
    normaA += a[i] * a[i];
    normaB += b[i] * b[i];
  }
  if (!normaA || !normaB) return 0;
  return producto / (Math.sqrt(normaA) * Math.sqrt(normaB));
}

module.exports = { hashContenido, escaparRegex, similitudCoseno };
