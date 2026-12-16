# Auditoría de optimización — North Services AI Assistant

Fecha: 16-12-2026. Alcance: `frontend/src`, `backend/src`, `backend/scripts`. Análisis de solo lectura; ningún cambio aplicado todavía.

**Resumen:** ~35 000 líneas analizadas. Se pueden quitar ~2 000–2 300 líneas (≈950 de CSS muerto, ~800 en `server.js`, ~450 en servicios y scripts, ~300 en componentes React) y ahorrar **1–2,5 s por pregunta al asistente**. Se encontraron además **3 errores reales**.

## Estado

- ✅ **Errores E1–E5** corregidos.
- ✅ **Fase 1** aplicada: búsquedas del chat en paralelo, embedding del chat sin bloqueos largos, inventario con cachés y sin traer vectores, cancelación al cerrar el chat, lecturas de descargas unidas. (Pendiente: caché de informes de Drive.)
- ✅ **Fase 2** aplicada: Firestore fuera del login (499 KB → 107 KB), contador de sesión aislado (la app ya no se redibuja cada segundo), respuestas del chat memorizadas, historial guardado con espera y tope de 100 mensajes, avisos con animación CSS, Papelera con refresco adaptativo, fuentes con `<link>`.
- ✅ **Fase 3** aplicada: 1 159 líneas de CSS sin uso (CSS 181 KB → 159 KB), 11 rutas sin uso (software/manuales heredados, variantes individuales de papelera y archivos, diagnósticos del RAG), 13 funciones sin uso, migración de inventario heredada, consulta de torque logs a una colección inexistente, 14 exportaciones internas, `react-markdown`, 5 imágenes sin uso y 3 ramas de props que nunca se usaban. Verificado en Atlas (solo lectura) que no quedan manuales, software, vectores con `manualId` ni colecciones de inventario antiguas.
  - Se conservó: la purga de la papelera al abrirla (evita mostrar elementos ya vencidos) y los scripts de `backend/scripts` (varios no están en git; borrarlos sería irreversible).
- ✅ **Fase 4** aplicada: una sola función para fragmentar → embeddings (antes 4 copias), utilidades compartidas `backend/src/utils/texto.js` y `utils/gemini.js` (hash, regex, similitud coseno y claves Gemini, antes 2–3 copias cada una), verificación de administrador y de cuenta activa unificadas, `apiJson` con `token`/`cuerpo`/`mensajeError` y 26 bloques de `fetch` migrados, `frontend/src/utils/formato.js`.
  - Hallazgo nuevo: el inventario no tiene índice vectorial en Atlas y descargaba todos sus vectores en cada pregunta. Ahora se guardan 5 min en memoria (se renuevan al sincronizar): una pregunta repetida pasa de 1,3–3 s a ~1 ms.
  - ✅ Creados en Atlas (16-12-2026) `vector_index_inventario_mwd` y `vector_index_inventario_motores` (768 dim., coseno, filtros `tipo` y `codigo`). La búsqueda usa ahora `$vectorSearch` (~140 ms) y devuelve los mismos resultados que la comparación exacta; la caché en memoria queda solo como respaldo.
  - No aplicado (riesgo mayor que el beneficio): componente `Modal` compartido (13 ventanas con títulos y comportamientos distintos, ~80 líneas), normalización genérica de versiones de archivos/recursos, y helper de errores 500 (no ahorra líneas).
- 📉 Líneas de código (archivos versionados): 35 000 → 32 877 (−2 123), más 4 archivos nuevos pequeños (≈80 líneas).

---

## Errores encontrados (corregir primero)

| # | Dónde | Problema | Riesgo del arreglo |
|---|---|---|---|
| E1 | `rag.service.js:198` | El id de cada fragmento es `archivoId:índice`, sin versión. Subir la versión 2 de un archivo o recurso **sobrescribe** los fragmentos de la versión 1: si luego se reactiva la v1 desde el historial, casi no queda contenido para la IA. | Medio (los vectores ya guardados conservan el id viejo) |
| E2 | `inventorySync.service.js:932` y `:1308` | Dos funciones con el mismo nombre `contieneSecuencia`; la segunda pisa a la primera. La búsqueda por ubicación usa la equivocada y una ubicación formada solo por palabras vacías coincide con cualquier pregunta. | Bajo |
| E3 | `server.js` (estado de pago Starlink) | `calcularEstadoPago` (panel) y `cicloPagado` (correos de recordatorio) calculan "¿está pagado?" con algoritmos distintos: el panel y los correos pueden no coincidir. | Medio |
| E4 | `server.js:7680` | La sincronización Starlink→MongoDB se traga sus errores: siempre responde "0 errores". | Bajo |
| E5 | `frontend/src/pages/Register.jsx:34,42` | `fetch('/api/roles')` y `/api/areas` sin `API_URL`: falla si el frontend se sirve desde otro dominio. | Bajo |

## Fase 1 — Velocidad del chat (mayor impacto)

1. **Búsquedas en paralelo** (`server.js:5792-5895`): RAG, inventario y web de la empresa se consultan una tras otra; no dependen entre sí. → `Promise.all`. Ahorro ≈0,3–1 s.
2. **Inventario prepara sus colecciones en cada pregunta** (`inventorySync:167`): 3 `listCollections` por consulta (el propio código dice ≈0,5 s). → ejecutarlo una vez por proceso.
3. **Embedding de inventario sin caché y con freno global de 1 s** (`inventorySync:208,300`): consultas simultáneas hacen fila. → caché de embeddings de consulta y freno solo en la sincronización masiva.
4. **Consultas de inventario traen el vector completo** (768 números por documento) sin usarlo. → `projection: { embedding: 0 }`.
5. **El chat espera los reintentos de embeddings** (hasta ~2 min si hay 429, por los reintentos agregados hoy). → en el chat, 1 reintento y sin esperar la pausa de una subida en curso.
6. **La generación sigue si el usuario cierra el chat**: no hay `req.on('close')`. → cancelar Gemini/Ollama al desconectarse (ahorra costo de API).
7. **Enlaces de descarga**: tres lecturas de Firestore seguidas (`server.js:6620`). → una sola.
8. **Informes de Drive**: los PDF se descargan y analizan de nuevo en cada pregunta (hasta 40 por consulta). → caché por `fileId + modifiedTime`.

## Fase 2 — Frontend: carga y fluidez

1. **Firestore se descarga en el login de todos** (`services/firebaseConfig.js`): solo lo usa el registro. ≈390 KB (110 KB gzip) menos en la primera carga.
2. **Toda la app se vuelve a dibujar cada segundo** (`hooks/useSesionSegura.js:37`): el contador de sesión actualiza el estado de `App` cada segundo y arrastra al Dashboard y al Chatbot. → contador aislado en su propio componente; comprobación de inactividad cada 15–30 s.
3. **Chat**: cada token recibido vuelve a procesar *todos* los mensajes; la lectura por voz re-dibuja todo por cada palabra; el historial se guarda en `localStorage` en cada fotograma y no tiene límite. → componente `MensajeChat` memorizado, guardado al terminar cada respuesta, tope de 100 mensajes.
4. **Toasts**: un `setInterval` de 50 ms por aviso. → animación CSS.
5. **Papelera**: re-dibujo cada segundo. → cada 60 s salvo elementos a menos de 1 h.
6. **Google Fonts** con `@import` en CSS (bloquea el render). → `<link rel="preconnect">` en `index.html`.

## Fase 3 — Código muerto (bajo riesgo)

**Backend**
- Rutas sin uso desde el frontend (~440 líneas): `GET /api/software`, `/api/software/:id/download`, `/api/manuales`, `/api/manuales/:id/download`, `DELETE /api/admin/software/:id`, `/api/admin/manuales/:id`, `DELETE /api/archivos/:id`, `POST /api/papelera/:id/restaurar`, `DELETE /api/papelera/:id/definitivo`, `POST /api/admin/rag/categorias` (copia de `/api/rag/categorias`). *Dudosas* (diagnóstico de admin, pueden usarse a mano): `/api/admin/rag/colecciones`, `/api/admin/rag/categorias` (GET), `/api/admin/rag/unificado/estado`.
- Funciones sin uso: `dormir`, `listarPdfsDirectos`, `activarPorArchivo`, `desactivarPorCategoria`, `activarPorCategoria`, `eliminarPorArchivo`, `invalidarCacheIndice`, `buscarHerramientasPorKit`, `limpiarCacheArbol`, `listarRolesExistentes`, variables sueltas (`texto`, `mongoDb`, `mesActual`, `añoActual`, …).
- ~25 exportaciones que solo se usan dentro de su propio archivo.
- Scripts obsoletos: `seedVectors.js` (roto: requiere `../src/db` y MySQL), `seedEclipseTouch.js`, `migrarRagUnificado.js`, `reorganizarEstructura.js`, `limpiarEstadoWebEmpresa.js`, `compararIngesta.js`.
- Migración de inventario heredada (`inventorySync:90-165`, ~85 líneas) — *confirmar en Atlas* que ya no existen las colecciones viejas.
- `GET /api/papelera` ejecuta la purga completa en cada visita; ya corre cada hora.

**Frontend**
- **~950 líneas de CSS sin uso** (de 5 077): casi todo `components.css`, el layout antiguo de landing en `App.css`, utilidades de `animations.css` y sus 8 `@keyframes`, `@keyframes spin` duplicado, selectores repetidos.
- Dependencia `react-markdown` instalada y no usada; imágenes sin uso (`hero.png`, `react.svg`, `vite.svg`, `public/icons.svg`, `public/favicon.svg`).
- Ramas de props que nunca se pasan (`Register` fuera de la tarjeta de login, `CalidadAsistente.onVerDetalle`, `SubirRecursos.alCompletar`), import `FiRefreshCw`, refs sin uso en `ToastContainer`.

## Fase 4 — Código duplicado (unificar)

| Duplicado | Copias | Propuesta | Ahorro |
|---|---|---|---|
| Fragmentar → embeddings → indexar | 4 rutas de subida en `server.js` | `construirVectores()` (también arregla E1) | ~100–130 líneas |
| Llamadas a Gemini (claves, embeddings, reintentos) | `server.js`, `documentParser`, `inventorySync` + 6 scripts | `src/utils/gemini.js` | ~150–250 líneas |
| `fetch` + token + manejo de error | 37 veces en el frontend | ampliar `apiJson` con `token` | ~120–150 líneas |
| Ventanas modales | 20 copias | componentes `<Modal>` y `<ConfirmDialog>` | ~100–140 líneas |
| Versiones de archivos y de recursos | `server.js` (normalizar, activar, borrar) | helpers genéricos | ~60–100 líneas |
| Comprobación de administrador | 3 estilos distintos (uno no ignora mayúsculas) | usar siempre `esAdministrador` | ~30–50 líneas |
| `estado !== 'activo'` | 12 copias con mensajes distintos | middleware `requireActivo` | incluido arriba |
| `res.status(500).json(...)` | 46 copias | `manejarError(res, error)` | ~46 líneas |
| Fechas de Lima, normalizar texto, similitud coseno, hash, escapar regex, formatear tamaño/fecha | 2–16 copias c/u | `utils/fechas.js`, `utils/texto.js`, `utils/formato.js` | ~140 líneas |

## Índices de MongoDB

- `scripts/crearIndices.js` crea índices de inventario sobre campos que **no existen** (`tool_id`, `status`, `serial_number`, `estado` en la raíz). Faltan `{tipo, codigo}` (único) y `{tipo, metadata_original.nombre}`.
- `rag_documents` filtra sin índice por `{recursoId, version}`, `{manualId}` y `{archivoId, version}`.
- El script está en `.gitignore`: lo ideal es que cada servicio cree sus índices al arrancar.

## Otros

- `google-auth-library` se usa (`googleDrive.js:13`) pero no está en `package.json`; funciona solo por dependencia transitiva.
- `backend/package-lock.json` no está en git.
