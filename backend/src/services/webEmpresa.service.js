/**
 * webEmpresa.service.js
 *
 * RAG alimentado con la información pública de https://northservices.com.pe/
 *
 * A diferencia de las categorías de conocimiento (que el Administrador
 * reparte por rol), esta fuente es de la CASA y describe lo que la empresa
 * ofrece: por eso está disponible para TODOS los roles sin tocar la
 * configuración de permisos. Si algún día se quisiera cerrarla, se decide
 * aquí y no en cada punto del chat.
 *
 * Los fragmentos viven en la única colección vectorial del sistema,
 * `rag_documents`, con `tipoFuente: 'web_empresa'`. El estado de la última
 * actualización se guarda en Firestore, junto al resto de datos de la
 * aplicación.
 */

const crypto = require('node:crypto');
const log = require('../utils/logger');
const { getDB } = require('../db/mongodb');
const rag = require('./rag.service');

const ORIGEN = 'web_empresa';
const CATEGORIA_ID = 'web_empresa';
const CATEGORIA_NOMBRE = 'Web de la Empresa';
// Estado de la última actualización y el interruptor de esta fuente: viven en
// MongoDB (configuracion_sistema, junto al interruptor de Google Drive), donde
// ya están los fragmentos de la web.
const COLECCION_CONFIG = 'configuracion_sistema';
const ID_CONFIG = 'web_empresa';
const TTL_CACHE_HABILITADO_MS = 15000;
let cacheHabilitado = { valor: true, expira: 0 };

const BASE_URL = (process.env.WEB_EMPRESA_URL || 'https://northservices.com.pe/').replace(/\/$/, '/');
const MAX_PAGINAS = parseInt(process.env.WEB_EMPRESA_MAX_PAGINAS || '25', 10);
const MAX_FRAGMENTOS = parseInt(process.env.WEB_EMPRESA_MAX_FRAGMENTOS || '400', 10);
const CONCURRENCIA = parseInt(process.env.EMBEDDING_CONCURRENCY || '5', 10);
const TAMANO_BLOQUE = 800;

// Umbral propio, más bajo que el de los manuales: los textos de una web
// comercial son cortos y muy publicitarios, así que la coseno entre la
// pregunta y un fragmento tiende a quedar por debajo del 0.56 que se usa con
// los manuales, aunque el fragmento sea justo el que responde.
const UMBRAL_RELEVANCIA = Number(process.env.WEB_EMPRESA_UMBRAL || '0.48');
const LIMITE_RESULTADOS = 5;
const MAX_DOCUMENTOS_REVISADOS = 4000;

// Las escrituras del rastreo son aditivas. Los borrados de vectores antiguos
// quedan desactivados salvo que se pida explícitamente con PERMITIR_LIMPIEZA.
const PERMITIR_LIMPIEZA = process.env.PERMITIR_LIMPIEZA === 'true';

// Evita que dos clics seguidos en "Actualizar" lancen dos rastreos: el segundo
// se rechaza y el frontend recibe el reporte del que ya estaba corriendo.
let actualizacionEnCurso = null;

// ============================================================
// EXTRACCIÓN DE TEXTO
// ============================================================

function decodificarEntidades(texto) {
  return texto
    .replace(/&#(\d+);/g, (_, codigo) => String.fromCharCode(Number(codigo)))
    .replace(/&#x([0-9a-f]+);/gi, (_, codigo) => String.fromCharCode(parseInt(codigo, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;|&rsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&hellip;/gi, '...')
    .replace(/&ndash;/gi, '-')
    .replace(/&mdash;/gi, '-')
    .replace(/&aacute;/gi, 'á')
    .replace(/&eacute;/gi, 'é')
    .replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&uacute;/gi, 'ú')
    .replace(/&ntilde;/gi, 'ñ');
}

// Convierte el HTML en texto plano conservando los saltos de línea de los
// bloques (párrafos, listas, celdas, encabezados). Sin esto el texto sale como
// un solo bloque largo y los fragmentos de 800 caracteres cortan frases a la
// mitad, lo que ensucia los embeddings.
function htmlAPlainText(html) {
  return decodificarEntidades(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|td|th|h1|h2|h3|h4|h5|h6|section|article|header|footer|nav|ul|ol|table|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .split('\n')
    .map((linea) => linea.replace(/[ \t]+/g, ' ').trim())
    // Las líneas de dos caracteres o menos son separadores de menú, viñetas o
    // restos del maquetado; no aportan nada al modelo y sí ocupan fragmentos.
    .filter((linea) => linea.length > 2)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extraerTitulo(html, url) {
  const coincidencia = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titulo = (coincidencia ? coincidencia[1] : '')
    .replace(/<[^>]+>/g, '')
    .trim();
  if (!titulo) return url;
  // La mayoría de sitios concatenan el nombre de la empresa con "| Título".
  return titulo.replace(/\s*[|–—-]\s*North Services[^|–—-]*$/i, '').trim() || titulo;
}

// Solo se siguen enlaces del mismo sitio que apuntan a páginas de contenido.
// Se descartan los archivos binarios (los PDF y los ZIP los cubre el módulo de
// recursos) y las rutas de plugins, temas y carpetas de imágenes.
function extraerEnlaces(html, base) {
  const origen = new URL(BASE_URL).origin;
  const enlaces = new Set();
  const patron = /href=["']([^"'#]+)["']/gi;
  let coincidencia;

  while ((coincidencia = patron.exec(html)) !== null) {
    try {
      const url = new URL(coincidencia[1], base);
      if (url.origin !== origen) continue;
      if (/\.(pdf|docx?|xlsx?|pptx?|vsdx?|png|jpe?g|gif|svg|webp|zip|rar|7z|mp4|avi|css|js|json|xml|ico|woff2?)(\?|$)/i.test(url.pathname)) continue;
      if (/(wp-json|wp-content|wp-admin|wp-includes|feed|xmlrpc|api|uploads|assets|img|images|fonts|plugins|themes|cache)/i.test(url.pathname)) continue;
      url.hash = '';
      url.search = '';
      enlaces.add(url.toString());
    } catch {
      // href inválido: se ignora.
    }
  }

  return [...enlaces];
}

// Une líneas en bloques de tamaño fijo sin partir una línea por la mitad
// (partir una frase a mitad de palabra es lo que peor degrada un embedding).
function dividirTextoEnBloques(texto, tamanioBloque = TAMANO_BLOQUE) {
  const bloques = [];
  let bloqueActual = '';

  for (const lineaOriginal of texto.replace(/\r\n/g, '\n').split('\n')) {
    const linea = lineaOriginal.trim();
    if (!linea) continue;

    const candidato = bloqueActual ? `${bloqueActual}\n${linea}` : linea;

    if (candidato.length > tamanioBloque) {
      if (bloqueActual.trim()) bloques.push(bloqueActual.trim());
      bloqueActual = linea;
    } else {
      bloqueActual = candidato;
    }
  }

  if (bloqueActual.trim()) bloques.push(bloqueActual.trim());
  return bloques;
}

// ============================================================
// RASTREO
// ============================================================

async function rastrearPaginas({ onProgress = () => {} } = {}) {
  const visitadas = new Set([BASE_URL]);
  const cola = [BASE_URL];
  const paginas = [];
  // Algunos sitios publican la misma portada en `/` y en `/index.html`. Sin
  // esta firma, el contenido institucional se indexaría dos veces y el
  // asistente recibiría el mismo fragmento duplicado en el contexto.
  const contenidosVistos = new Set();

  while (cola.length && paginas.length < MAX_PAGINAS) {
    const url = cola.shift();

    try {
      const respuesta = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (North Services AI RAG)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });

      if (!respuesta.ok) {
        onProgress(`Omitida ${url} (HTTP ${respuesta.status})`);
        continue;
      }

      const html = await respuesta.text();
      const texto = htmlAPlainText(html);

      if (texto.length < 200) {
        onProgress(`Omitida ${url} (sin contenido textual)`);
        continue;
      }

      const firma = `${texto.length}|${texto.slice(0, 300)}`;
      if (contenidosVistos.has(firma)) {
        onProgress(`Omitida ${url} (contenido ya leído en otra dirección)`);
        continue;
      }
      contenidosVistos.add(firma);

      paginas.push({ url, titulo: extraerTitulo(html, url), texto });
      onProgress(`Leída ${url} (${texto.length} caracteres)`);

      for (const enlace of extraerEnlaces(html, url)) {
        if (!visitadas.has(enlace)) {
          visitadas.add(enlace);
          cola.push(enlace);
        }
      }
    } catch (error) {
      onProgress(`Error en ${url}: ${error.message}`);
    }
  }

  return paginas;
}

// ============================================================
// ACTUALIZACIÓN (INDEXACIÓN)
// ============================================================

/**
 * Vuelve a rastrear la web y reescribe los vectores de `origen: 'web_empresa'`.
 *
 * `generarEmbedding` se inyecta desde server.js para que este servicio use
 * exactamente la misma función (y la misma rotación de claves de respaldo) que
 * el resto del RAG, en vez de mantener una segunda copia.
 */
async function actualizarInformacionWeb({ generarEmbedding, onProgress = () => {} } = {}) {
  if (typeof generarEmbedding !== 'function') {
    throw new Error('No se recibió la función de embeddings.');
  }

  // Marca del inicio del trabajo. Todo vector con fecha anterior a esta marca
  // es de una indexación previa y se desactiva al final. Usar la hora de inicio
  // y no una ventana fija evita tocar por error los vectores recién creados si
  // la indexación tarda más de un minuto.
  const inicioIndexacion = new Date();

  onProgress('Revisando los datos actuales de la página...');

  const paginas = await rastrearPaginas({ onProgress });

  if (!paginas.length) {
    throw new Error('No se pudo leer ninguna página de la web de la empresa. Revisa la conexión del servidor o la dirección configurada.');
  }

  const fragmentos = [];
  for (const pagina of paginas) {
    const bloques = dividirTextoEnBloques(pagina.texto);
    bloques.forEach((contenido, indice) => {
      fragmentos.push({
        contenido_texto: contenido,
        urlPagina: pagina.url,
        tituloPagina: pagina.titulo,
        parte: indice + 1,
      });
    });
  }

  const aIndexar = fragmentos.slice(0, MAX_FRAGMENTOS);

  onProgress(`Generando vectores de ${aIndexar.length} fragmentos...`);

  const vectores = [];
  let indice = 0;
  let errores = 0;

  const trabajador = async () => {
    while (indice < aIndexar.length) {
      const fragmento = aIndexar[indice++];
      try {
        const embedding = await generarEmbedding(fragmento.contenido_texto);
        const hashPagina = crypto
          .createHash('sha256')
          .update(fragmento.urlPagina)
          .digest('hex')
          .slice(0, 16);
        vectores.push({
          documentoId: `web:${hashPagina}:${fragmento.parte}`,
          tipoFuente: ORIGEN,
          origen: ORIGEN,
          categoriaId: CATEGORIA_ID,
          categoriaNombre: CATEGORIA_NOMBRE,
          urlPagina: fragmento.urlPagina,
          tituloPagina: fragmento.tituloPagina,
          nombreManual: `Web de la Empresa: ${fragmento.tituloPagina}`,
          titulo_seccion: `${fragmento.tituloPagina} (Parte ${fragmento.parte})`,
          parte: fragmento.parte,
          contenido_texto: fragmento.contenido_texto,
          embedding,
          fechaIndexacion: new Date(),
        });
      } catch (error) {
        errores += 1;
        if (errores <= 5) onProgress(`Fragmento sin vector (${fragmento.urlPagina}): ${error.message}`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, CONCURRENCIA) }, () => trabajador()));

  // Los vectores nuevos se escriben primero y los antiguos se desactivan
  // después: si el rastreo falla a medio camino, el asistente sigue teniendo
  // la información anterior en vez de quedarse sin nada.
  if (!vectores.length) {
    throw new Error('La web se leyó correctamente, pero ningún fragmento pudo convertirse en vector. Revisa la configuración de embeddings.');
  }

  const insercion = await rag.indexarVectores(vectores);
  const desactivados = await rag.desactivarPorOrigen(ORIGEN, { anterioresA: inicioIndexacion });
  let eliminados = { eliminados: 0 };
  if (PERMITIR_LIMPIEZA) {
    eliminados = await rag.eliminarPorOrigen(ORIGEN, { anterioresA: inicioIndexacion });
  } else {
    console.warn('[WEB] Vectores anteriores conservados como inactivos (PERMITIR_LIMPIEZA != true).');
  }

  const resumen = {
    ok: true,
    paginas: paginas.length,
    fragmentos: insercion.escritos || vectores.length,
    fragmentosConError: errores,
    vectoresAnterioresDesactivados: desactivados.modificados || 0,
    vectoresAnterioresEliminados: eliminados.eliminados || 0,
    coleccion: rag.COLECCION,
    fechaActualizacion: new Date().toISOString(),
    mensaje: `Información de la web actualizada: ${paginas.length} página(s) y ${insercion.escritos || vectores.length} fragmento(s) indexados.`,
  };

  await getDB().collection(COLECCION_CONFIG).updateOne(
    { _id: ID_CONFIG },
    { $set: { ultimaActualizacion: { ...resumen, actualizadoPor: 'web_empresa' } } },
    { upsert: true }
  );

  onProgress(resumen.mensaje);
  return resumen;
}

// Ejecuta la actualización salvo que ya haya una en marcha, en cuyo caso se
// espera a esa y se devuelve su resultado en lugar de rastrear dos veces.
async function actualizarInformacionWebEnSerio(opciones = {}) {
  if (actualizacionEnCurso) {
    log.info('[WEB] Ya hay una actualización en curso; se espera a que termine.');
    return actualizacionEnCurso;
  }

  actualizacionEnCurso = actualizarInformacionWeb(opciones).finally(() => {
    actualizacionEnCurso = null;
  });

  return actualizacionEnCurso;
}

function estaActualizando() {
  return actualizacionEnCurso !== null;
}

// ============================================================
// BÚSQUEDA
// ============================================================

function similitudCoseno(a, b) {
  let dot = 0;
  let normaA = 0;
  let normaB = 0;
  const largo = Math.min(a.length, b.length);

  for (let i = 0; i < largo; i += 1) {
    dot += a[i] * b[i];
    normaA += a[i] * a[i];
    normaB += b[i] * b[i];
  }

  if (!normaA || !normaB) return 0;
  return dot / (Math.sqrt(normaA) * Math.sqrt(normaB));
}

// Respaldo para cuando Atlas no tiene (todavía) el índice vectorial: se
// recorren solo los fragmentos de la web y se compara en memoria. Es una
// fuente pequeña, así que esta salida no deja al asistente sin ella.
async function buscarEnMemoria(vectorConsulta, limite) {
  const documentos = await getDB()
    .collection(rag.COLECCION)
    .find({ tipoFuente: ORIGEN, activo: { $ne: false }, embedding: { $exists: true } })
    .project({
      embedding: 1,
      contenido_texto: 1,
      titulo_seccion: 1,
      nombreManual: 1,
      tituloPagina: 1,
      urlPagina: 1,
      fechaIndexacion: 1,
    })
    .limit(MAX_DOCUMENTOS_REVISADOS)
    .toArray();

  return documentos
    .map((documento) => ({
      documento,
      score: similitudCoseno(vectorConsulta, documento.embedding),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limite)
    .map(({ documento, score }) => {
      const { embedding, ...resto } = documento;
      return {
        ...resto,
        score,
        origenWeb: true,
        fuenteWeb: BASE_URL,
      };
    });
}

/**
 * Busca fragmentos de la web de la empresa parecidos a la consulta.
 *
 * Devuelve siempre un arreglo (nunca lanza): si la web aún no está indexada o
 * falla la consulta, el chat sigue contestando con el resto de fuentes.
 */
async function buscarEnWebEmpresa(vectorConsulta, limite = LIMITE_RESULTADOS) {
  if (!Array.isArray(vectorConsulta) || !vectorConsulta.length) return [];

  try {
    const coleccion = getDB().collection(rag.COLECCION);
    const indice = await rag.indiceDisponible();

    if (!indice) {
      const resultados = await buscarEnMemoria(vectorConsulta, limite);
      log.debug(`Búsqueda directa en la web de la empresa: ${resultados.length} resultados`);
      return resultados;
    }

    const filas = await coleccion
      .aggregate([
        {
          $vectorSearch: {
            index: rag.INDICE,
            path: 'embedding',
            queryVector: vectorConsulta,
            numCandidates: Math.max(20, limite * 4),
            limit: limite,
            filter: {
              tipoFuente: { $eq: ORIGEN },
              activo: { $eq: true },
            },
          },
        },
        {
          $project: {
            _id: 1,
            contenido_texto: 1,
            titulo_seccion: 1,
            nombreManual: 1,
            tituloPagina: 1,
            urlPagina: 1,
            fechaIndexacion: 1,
            score: { $meta: 'vectorSearchScore' },
          },
        },
      ])
      .toArray();

    log.debug(`Búsqueda vectorial en la web de la empresa: ${filas.length} resultados`);
    return filas.map((fila) => ({ ...fila, origenWeb: true, fuenteWeb: BASE_URL }));
  } catch (error) {
    // El índice no existe, no tiene los campos de filtro o la consulta falló.
    console.warn(`[WEB] Búsqueda vectorial no disponible (${error.message}); usando búsqueda directa.`);
    try {
      return await buscarEnMemoria(vectorConsulta, limite);
    } catch (errorMemoria) {
      console.warn(`[WEB] Tampoco se pudo buscar en la web de la empresa: ${errorMemoria.message}`);
      return [];
    }
  }
}

// Estado que se muestra junto al botón de actualizar.
// Interruptor de la fuente "web de la empresa" para el asistente. Apagado, el
// chat deja de buscar en la web; los enlaces a la página siguen visibles en la
// interfaz porque son enlaces globales. Por defecto está encendido.
async function estaHabilitada() {
  if (cacheHabilitado.expira > Date.now()) return cacheHabilitado.valor;
  try {
    const config = await getDB().collection(COLECCION_CONFIG).findOne(
      { _id: ID_CONFIG },
      { projection: { habilitado: 1 } }
    );
    cacheHabilitado = { valor: config?.habilitado !== false, expira: Date.now() + TTL_CACHE_HABILITADO_MS };
  } catch (error) {
    log.warn(`[WEB] No se pudo leer el interruptor; se mantiene el último valor: ${error.message}`);
  }
  return cacheHabilitado.valor;
}

async function guardarHabilitada(habilitado, usuario) {
  await getDB().collection(COLECCION_CONFIG).updateOne(
    { _id: ID_CONFIG },
    { $set: { habilitado, habilitadoActualizadoEn: new Date(), habilitadoActualizadoPor: usuario || null } },
    { upsert: true }
  );
  cacheHabilitado = { valor: habilitado, expira: Date.now() + TTL_CACHE_HABILITADO_MS };
}

async function obtenerEstado() {
  try {
    const [fragmentos, config] = await Promise.all([
      getDB().collection(rag.COLECCION).countDocuments({
        tipoFuente: ORIGEN,
        activo: { $ne: false },
      }),
      getDB().collection(COLECCION_CONFIG).findOne({ _id: ID_CONFIG }),
    ]);
    const datos = config?.ultimaActualizacion || null;

    return {
      url: BASE_URL,
      habilitada: config?.habilitado !== false,
      fragmentos,
      indexada: fragmentos > 0,
      actualizando: estaActualizando(),
      ultimaActualizacion: datos?.fechaActualizacion || null,
      ultimaPaginas: datos?.paginas ?? null,
    };
  } catch (error) {
    return {
      url: BASE_URL,
      habilitada: cacheHabilitado.valor,
      fragmentos: 0,
      indexada: false,
      actualizando: estaActualizando(),
      ultimaActualizacion: null,
      ultimaPaginas: null,
      error: error.message,
    };
  }
}

module.exports = {
  ORIGEN,
  BASE_URL,
  UMBRAL_RELEVANCIA,
  actualizarInformacionWeb,
  actualizarInformacionWebEnSerio,
  buscarEnWebEmpresa,
  obtenerEstado,
  estaActualizando,
  estaHabilitada,
  guardarHabilitada,
  // Se exportan para poder probarlas sin rastrear la web entera.
  htmlAPlainText,
  dividirTextoEnBloques,
  extraerEnlaces,
  extraerTitulo,
};