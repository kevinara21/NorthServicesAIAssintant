# North Services AI Assistant

Plataforma interna de **North Services & Rental Tools** para consultar conocimiento
de la empresa, administrar documentos y recursos compartidos, y acceder a
información sincronizada de operaciones e inventarios. La aplicación combina
una interfaz React, un backend Node.js/Express, Firebase, MongoDB Atlas y
servicios externos que se habilitan mediante configuración.

> Esta documentación describe las funciones implementadas en el código. Las
> integraciones externas requieren permisos, credenciales y servicios activos;
> su disponibilidad no depende únicamente de la aplicación.

## Contenido

- [Resumen de módulos](#resumen-de-módulos)
- [Stack tecnológico](#stack-tecnológico)
- [Arquitectura e integraciones](#arquitectura-e-integraciones)
- [Asistente y fuentes RAG](#asistente-y-fuentes-rag)
- [Documentos, indexación y papelera](#documentos-indexación-y-papelera)
- [Recursos y control de versiones](#recursos-y-control-de-versiones)
- [Inventarios MWD y Motores en cPanel](#inventarios-mwd-y-motores-en-cpanel)
- [Página web institucional](#página-web-institucional)
- [Google Drive compartido](#google-drive-compartido)
- [Usuarios, roles y permisos](#usuarios-roles-y-permisos)
- [Contraseñas, verificación y mensajes](#contraseñas-verificación-y-mensajes)
- [Monitoreo y Starlink](#monitoreo-y-starlink)
- [Auditoría y calidad de las respuestas](#auditoría-y-calidad-de-las-respuestas)
- [Buzón de sugerencias](#buzón-de-sugerencias)
- [Acerca de](#acerca-de)
- [Sesión, notificaciones y accesibilidad](#sesión-notificaciones-y-accesibilidad)
- [Estructura del repositorio](#estructura-del-repositorio)
- [Configuración y ejecución local](#configuración-y-ejecución-local)
- [API del backend: grupos principales](#api-del-backend-grupos-principales)
- [Límites y responsabilidades](#límites-y-responsabilidades)

## Resumen de módulos

| Área | Qué incluye | Quién lo usa |
|---|---|---|
| Asistente | Chat con respuestas en streaming y formato de listas, fuentes consultadas, voz, avisos periódicos de ayuda y avisos de servicios externos | Usuarios autenticados con acceso al chat |
| Archivos | Biblioteca de PDFs por categoría, búsqueda, selección múltiple, borradores, papelera y versiones | Usuarios según rol y categoría |
| Recursos | Catálogo de software y manuales con descargas, versiones y edición administrativa | Usuarios con permiso al módulo; publicación solo administradores |
| Monitoreo | Enlaces a pozos activos para consulta operativa | Usuarios autenticados |
| Starlink | Administración de servicios, facturación, recordatorios de pago por correo y sincronización automática al conocimiento de IA | Administración; consulta restringida por permiso |
| Inventarios | Sincronización desde cPanel y consulta desde el asistente de los inventarios MWD/LWD y Motores | Administración para sincronizar; consulta por chat |
| Información | Página informativa del sistema: propósito, capacidades, desarrollador y contacto | Todos los usuarios autenticados |
| Sugerencias | Buzón anónimo para proponer mejoras, con imágenes opcionales y borrador local | Todos los usuarios autenticados; lectura solo administradores |
| Auditoría | Registro anónimo de consultas y descargas, calidad de las respuestas, reportes PDF y Excel, y revisión de sugerencias | Administradores |
| Administración | Usuarios, roles, permisos, categorías, sincronizaciones, web institucional y borradores | Administradores |

## Stack tecnológico

**Frontend**

- React 19 con Vite 8.
- Axios para peticiones HTTP, React Markdown para respuestas del asistente y
  React Icons para iconografía.
- Estilos CSS propios con variables de tema claro/oscuro, layout responsive y
  componentes comunes.

**Backend**

- Node.js con Express 5, CORS, Multer y dotenv.
- Firebase Admin SDK para autenticación, perfiles y datos operativos.
- MongoDB Atlas para documentos RAG, borradores, sincronizaciones, inventarios,
  recordatorios, registro anónimo de auditoría, sugerencias y otros datos de
  servicio.
- Nodemailer para correo SMTP; cliente HTTP interno para Infobip, Gemini,
  Ollama y el puente de inventario.
- ExcelJS, PDFKit y svg-to-pdfkit para los reportes de auditoría en Excel y
  PDF (con el logo vectorial de la empresa).

**IA y búsqueda**

- Generación de respuestas con Gemini, con alternativa Ollama cuando está
  configurada.
- Embeddings y RAG sobre MongoDB Atlas.
- Parsing de PDFs con Gemini y alternativa local con `pdf2json`.

> Las versiones corresponden a las declaradas en `frontend/package.json` y
> `backend/package.json`.

## Arquitectura e integraciones

```text
Navegador (React/Vite)
  ├── Firebase Auth + token ID
  ├── /api/chat (SSE)
  └── /api/eventos (SSE notificaciones en vivo)
        │
        ▼
Backend Express
  ├── Firebase Admin / Firestore  -> usuarios, perfiles, roles, recursos, Starlink
  ├── MongoDB Atlas               -> RAG, borradores, papelera, inventarios, web,
  │                                  auditoría y sugerencias
  ├── Google Drive (solo lectura) -> PDFs operativos compartidos
  ├── Puente PHP cPanel           -> inventarios MWD y Motores
  ├── Gemini / Ollama             -> respuestas, embeddings y parsing
  └── SMTP / Infobip              -> verificación, avisos y Starlink
```

El frontend envía el token de Firebase en `Authorization: Bearer <token>`.
El backend valida la identidad, carga el perfil, aplica reglas de rol y expone
las rutas de negocio. Las credenciales sensibles permanecen del lado del
servidor; las variables `VITE_*` solo contienen configuración pública del
cliente.

Los servicios externos son opcionales según el módulo: Google Drive para
reportes operativos, puente PHP para inventarios del hosting, Gemini/Ollama para
IA y parsing, e Infobip/correo SMTP para mensajes de verificación y notificación.

## Asistente y fuentes RAG

El chat envía la consulta a `POST /api/chat` y recibe la respuesta como flujo
SSE. El backend recupera contexto desde MongoDB, puede complementar con Drive o
inventarios y transmite el texto conforme se genera. El frontend conserva el
historial por usuario en el navegador y muestra las fuentes o documentos que
sustentaron la respuesta.

El sistema prompt limita al asistente al contexto de North Services & Rental
Tools. Si la pregunta está fuera de alcance, la respuesta lo indica y redirige a
temas de la plataforma. La visibilidad del conocimiento depende del rol: las
categorías documentales se filtran por permisos, mientras que las fuentes
compartidas configuradas para todos los usuarios autenticados permanecen
disponibles.

El modelo de chat y el proveedor pueden configurarse por entorno. Si la
respuesta proviene de un servicio externo o alternativo, la interfaz lo indica
en el mensaje.

### Formato de las respuestas

- Las respuestas se piden con un resumen breve y, cuando hay varios elementos,
  como listas (`- ` o numeradas) con etiquetas en negrita (`**Ubicación:** BASE`)
  y sublistas sangradas. El título de cada elemento es solo su identificador
  (por ejemplo, el número de kit), sin repetir los campos que van debajo. No se
  usan encabezados, tablas ni bloques de código.
- Las respuestas rápidas del inventario (motores, MWD, baterías, ubicaciones,
  Starlink) también se devuelven como listas con resumen por estado o sección.
- El chat interpreta ese formato (listas, sublistas y negrita) y lo mantiene
  durante la lectura en voz alta: la palabra que se está leyendo se resalta
  dentro de la respuesta formateada. La descarga en TXT quita las marcas.
- En las consultas de pagos de Starlink, los kits **inactivos** no se cuentan
  en pagos pendientes, vencimientos ni totales, salvo que la pregunta los pida.

### Interfaz del chat

- La barra superior del panel agrupa voz, un botón **Configuración** y el
  botón **Chat** para descargar la conversación. En móvil se muestra en una
  sola fila y el menú de configuración se ajusta al ancho del panel.
- **Avisos de ayuda**: con el chat cerrado, aparece cada 4 minutos (el primero
  a los 45 segundos y hasta 5 por sesión) una burbuja sobre el botón **IA** que
  recuerda lo que puede hacer el asistente: software, manuales e inventario.
  No sale mientras el usuario escribe ni con la pestaña oculta. Se puede cerrar,
  apagar con **No mostrar más** o desde **Configuración → Avisos de ayuda**; la
  preferencia se guarda en el navegador por usuario.
- **Valorar respuestas**: debajo de cada respuesta terminada aparecen los
  botones **útil** (verde) y **no útil** (rojo). Al marcar *no útil* se puede
  indicar un motivo de una lista fija: incorrecta, incompleta, fuente
  equivocada o no entendió la pregunta. La valoración es anónima, se puede
  cambiar o quitar durante 7 días y no consume el límite de consultas del chat.
  Cada usuario puede ocultar los botones desde **Configuración → Valorar
  respuestas**; la preferencia se guarda en el navegador por usuario.

## Documentos, indexación y papelera

### Biblioteca y subida

La vista **Archivos** permite buscar, filtrar por categoría, descargar,
seleccionar varios elementos y enviarlos a papelera. Las categorías provienen
del backend y pueden crearse al subir archivos; los usuarios ven las categorías
disponibles según su rol.

Los PDFs se suben al backend, se validan, se almacenan en el servidor y se
registran en la biblioteca. La extracción e indexación RAG ocurre después de
guardar el archivo: el contenido se divide en fragmentos, se generan embeddings
y se guarda en MongoDB Atlas. Si el parsing estructurado falla, el sistema puede
usar una alternativa de extracción y dejar el estado visible en la interfaz.

La subida informa el progreso mediante notificaciones persistentes en pantalla.

### Borradores

Un borrador conserva archivos PDF y metadatos de categoría sin publicarlos en la
biblioteca ni indexarlos para el asistente. Los borradores pueden retomarse,
revisarse o eliminarse antes de publicarse.

### Papelera y retención

La eliminación desde Archivos mueve los elementos a la papelera por 30 días.
Durante ese periodo se pueden restaurar a la biblioteca. El borrado definitivo
elimina el archivo físico, su copia temporal y sus fragmentos RAG asociados.

La papelera no es una papelera general del hosting ni un control de versiones:
afecta a los documentos administrados por este módulo.

## Recursos y control de versiones

### Recursos de software y manuales

La sección **Recursos** centraliza software y manuales publicados por la
organización. Cada recurso puede incluir descripción, manual PDF y/o instalador
(ZIP/RAR), con descarga desde la interfaz.

- Los usuarios con permiso al módulo pueden **ver y descargar** recursos.
- Solo los **administradores** pueden publicar nuevos recursos, editar
  descripciones, publicar nuevas versiones o gestionar versiones.

### Versionado

Tanto recursos como archivos soportan historial de versiones desde su modal de
gestión:

- **Publicar nueva versión**: se adjunta el nuevo manual/instalador o archivo.
  La versión publicada queda activa.
- **Activar versión anterior**: se puede seleccionar manualmente una versión
  previa como activa.
- **Eliminar versión**: elimina una versión específica del historial.
- **Aislamiento**: solo la versión activa queda disponible para la UI y para el
  RAG/IA. Las versiones anteriores se aíslan marcándolas como inactivas en
  `rag_documents` (`activo: false`); no se mueven a `rag_documents_trash`.

### Validaciones de archivos

- Manuales de recursos: solo `.pdf`.
- Instaladores de recursos: solo `.zip` o `.rar`.
- Si el archivo seleccionado no cumple el formato permitido, la interfaz muestra
  error y limpia la selección.

## Inventarios MWD y Motores en cPanel

Los módulos de inventario consultan datos de origen alojados en cPanel a través
de un puente PHP de solo lectura (`backend/inventory-bridge.php`). El puente
debe instalarse en el hosting, con token y credenciales privadas fuera del
repositorio y fuera del directorio público.

El panel de **Conocimiento y permisos por rol** permite sincronizar cada
inventario por separado y muestra contadores, errores y última sincronización.
Solo se permite ejecutar una sincronización de inventario a la vez. Los
embeddings de registros cuyo contenido no cambió pueden reutilizarse; los
registros modificados se vuelven a calcular.

La sincronización de estos inventarios se inicia desde el panel y no sustituye
las aplicaciones operativas del hosting.

El asistente puede consultar campos disponibles del origen, entre ellos
identificadores y tipo de herramienta, ubicación, estado, inspección,
mantenimiento, horas, porcentajes, conexiones, unidades, observaciones,
secciones, series y fechas. También resuelve algunas consultas estructuradas
de conteo, listado, equipo operativo, porcentaje, inspecciones y fechas. El
contenido y precisión dependen de los datos existentes en el sistema fuente y
de la última sincronización completada.

La interfaz ofrece además enlaces para abrir los sistemas operativos originales
de Inventario MWD/LWD e Inventario Motors. La aplicación no cambia registros en
esos sistemas ni reemplaza sus pantallas.

## Página web institucional

El backend rastrea `https://northservices.com.pe/`, divide su texto en
fragmentos con embeddings y los guarda en MongoDB. Desde **Conocimiento y
permisos por rol** el Administrador puede:

- **Actualizar página**: vuelve a leer la web en segundo plano; el panel muestra
  la fecha de la última actualización.
- **Habilitar o deshabilitar** la página web como fuente del asistente para
  todos los usuarios. Deshabilitada, el chat no la consulta; los enlaces a la
  página oficial y a los inventarios siguen visibles.

El estado (interruptor y última actualización) se guarda en MongoDB, en
`configuracion_sistema` → `web_empresa`. Ya no se usa la colección de Firestore
`estado_web_empresa`.

## Google Drive compartido

La integración de Drive se ejecuta desde el backend con acceso de solo lectura
(`drive.readonly`) a la carpeta compartida de Operaciones y sus subcarpetas. El
dashboard ofrece un enlace para abrir Drive directamente; el chat puede
localizar PDFs de reportes, recorrer carpetas, descargar el contenido al
servidor y aportar el documento o texto extraído a la generación de respuestas.

La selección puede usar el año, palabras clave o carpeta detectada en la
pregunta y dispone de límites, timeouts y caché del árbol de archivos. En caso
de error al extraer PDF, puede usar texto de respaldo si está disponible. Drive
es una fuente separada del repositorio documental MongoDB: subir un PDF a
**Archivos** no lo sube a Drive, y Drive no se utiliza como destino de escritura
de la aplicación.

El Administrador puede habilitar o deshabilitar Drive para todos desde
**Conocimiento y permisos por rol** (se guarda en MongoDB,
`configuracion_sistema` → `google_drive`). Deshabilitado, el asistente deja de
consultar los reportes de Drive, pero el enlace **Drive compartido** del inicio
sigue visible porque es un enlace global.

La integración necesita que la cuenta de servicio o credencial de aplicación
configurada tenga acceso a la carpeta compartida. El identificador de carpeta
puede configurarse en el backend sin colocar credenciales en el código.

## Usuarios, roles y permisos

### Registro y ciclo de cuenta

- El registro crea una solicitud con nombre, apellido, área y rol solicitado.
  El correo de la plataforma se forma con el nombre y apellido bajo el dominio
  corporativo.
- Una cuenta nueva queda en estado **pendiente** y no puede iniciar una sesión
  operativa hasta que un administrador la habilite.
- El panel administrativo permite revisar usuarios, actualizar su estado,
  área y rol.
- Los nombres de rol y áreas pueden surgir de los registros existentes; el
  sistema también incluye roles base para el formulario.
- Un administrador conserva privilegios administrativos; el panel ofrece
  gestión de usuarios y permisos además de los módulos correspondientes.

### Acceso por rol

El administrador mantiene desde **Conocimiento y permisos por rol** una matriz
de acceso a categorías y módulos. Los permisos se guardan en MongoDB y se
verifican también desde el backend; ocultar una opción en la interfaz no es el
mecanismo de seguridad.

- El administrador puede consultar todas las categorías activas.
- Los demás roles consultan únicamente las categorías asignadas, además de las
  fuentes compartidas del sistema.
- Para roles nuevos sin matriz guardada, **Software y Manuales** se habilita
  inicialmente y Starlink permanece deshabilitado; el administrador puede
  cambiar los permisos desde el panel.
- Un usuario activo puede crear una categoría al subir un archivo; el backend
  asigna esa categoría al rol creador.
- Las categorías se pueden renombrar, editar, desactivar, reactivar o eliminar.
  Desactivar una categoría retira temporalmente sus archivos del RAG y los
  envía al flujo de papelera.
- **Software y Manuales** y **Starlink** son módulos con permiso separado de las
  categorías documentales. El administrador tiene acceso total.
- **Publicar recursos** (subir software/manuales nuevos o nuevas versiones) es
  una acción exclusiva de administradores, aunque otros roles tengan permiso de
  lectura del módulo.
- El acceso a la página de empresa y al conocimiento compartido de Drive no se
  restringe por la matriz de categorías.

### Gestión de roles

- La matriz de permisos muestra el **número de usuarios** asignados a cada rol.
- Al eliminar un rol con usuarios asignados, el sistema exige seleccionar un
  **rol de destino** para migrarlos antes de completar la eliminación.
- Las actualizaciones de permisos de rol emiten notificaciones en vivo a los
  usuarios activos para que refresquen la página y vean los cambios.

## Contraseñas, verificación y mensajes

### Contraseña de la plataforma

El perfil permite cambiar la contraseña actual y configurar o cambiar una
contraseña propia para la aplicación. El botón **Guardar cambios** de los datos
personales está en la fila de la foto de perfil, a la derecha. En caso de olvido, puede solicitarse un
código por correo y definir una nueva contraseña con ese código.

### Foto de perfil

- Desde **Mi perfil** se puede subir, cambiar o quitar una foto (JPG, PNG o
  WebP, hasta 15 MB el original). El navegador la recorta al centro y la reduce
  a 400×400 en WebP antes de enviarla, de modo que pesa decenas de KB sin
  perder calidad visible.
- El backend valida el formato por su contenido, admite hasta 600 KB y guarda
  un único archivo por usuario en `backend/storage/perfiles/`. En Firestore
  solo queda `fotoPerfilVersion`, que sirve para refrescar la caché.
- La foto aparece en la esquina superior junto al correo; al pulsarla se abre
  **Mi perfil**. Sin foto se muestra la inicial del nombre.

### Verificación OTP

La verificación de contacto puede usar correo, SMS o WhatsApp según la
configuración del backend y los servicios disponibles. Los códigos se generan
con vigencia limitada y se validan en el servidor. El número verificado se
conserva para recordatorios y otras comunicaciones configuradas.

### Mensajería operativa

- **Correo SMTP**: recuperación de contraseña, notificaciones administrativas y
  comunicaciones de Starlink.
- **Infobip SMS/WhatsApp**: verificación OTP y recordatorios de Starlink cuando
  el servicio está configurado y el contacto es apto.
- **WhatsApp Web**: la interfaz puede abrir un enlace preparado con el mensaje
  para que el usuario lo envíe manualmente.

## Monitoreo y Starlink

### Monitoreo de pozos

El módulo de monitoreo guarda enlaces compartidos de pozos. Permite crear,
editar y eliminar accesos para abrir los portales de monitoreo desde la
aplicación, sin reemplazarlos.

### Starlink

El módulo administrativo de Starlink permite registrar servicios, cliente,
localidad, fecha de corte, monto, estado, correo y teléfono. La vista incluye
filtros, búsqueda, indicadores y accesos para contactar al responsable.

- Al guardar cambios, el backend sincroniza automáticamente la información
  relevante a la base de conocimiento (MongoDB/RAG) para consultas de IA.
- Los recordatorios usan la fecha de corte configurada y pueden enviarse por
  correo, SMS o WhatsApp según la disponibilidad del servicio.
- **Recordatorios por correo**: el panel **Avisos de pago de Starlink** muestra
  a las personas con acceso al módulo. Para cada una se activa o desactiva el
  envío (campana) y se elige, arrastrando un punto sobre una línea, **un día
  antes del vencimiento** (el mismo día, 1, 2, 3, 5, 7, 10 o 15) y **un día
  después** (1 a 15 días, o **Nunca**). El aviso posterior solo se envía si el
  pago sigue sin registrarse. **Enviar ahora** manda en el momento un correo
  con los pagos pendientes. El administrador ve a todos; los demás, solo su
  propia fila.
- El número de teléfono se normaliza para reducir errores de envío.
- El módulo administra datos internos; no consulta ni modifica el portal externo
  de Starlink.

## Auditoría y calidad de las respuestas

El módulo **Auditoría** (solo administradores) tiene dos pestañas: **Uso y
calidad** y **Sugerencias**. La pestaña de sugerencias muestra un contador con
las que están sin revisar.

### Registro anónimo

- Se registra cada consulta al asistente y cada descarga de software, manuales
  o archivos en la colección `auditoria_eventos` de MongoDB.
- **No se guarda el texto de las preguntas ni quién consultó o descargó.** Cada
  evento solo tiene la fecha, el resultado (respondida con fuentes, sin fuentes,
  fuera de alcance, saludo, error, cancelada o rechazada), las fuentes citadas o
  el archivo descargado, el tiempo de respuesta y, si existe, la valoración.
- El registro se escribe cuando la respuesta ya terminó; un error al guardarlo
  nunca interrumpe al usuario.

### Uso y calidad

- Indicadores: consultas, descargas, promedio mensual y tiempo de respuesta.
- **Calidad de las respuestas**: porcentaje de respuestas útiles de los últimos
  30 días, totales de útiles y no útiles, y la variación frente a los 30 días
  anteriores.
- Gráfico de uso en el tiempo agrupado por hora (rangos de hasta 7 días), día,
  semana o mes, en hora de Lima.
- Paneles de motivos de respuestas no útiles, fuentes que aparecen en
  respuestas no útiles, resultado de las consultas, fuentes más citadas y
  descargas más frecuentes.
- Filtros por fecha, tipo de evento, valoración (útil, no útil o sin valorar)
  y búsqueda, con detalle paginado de la actividad.

### Reportes

- **Reporte PDF** en A4 horizontal: indicadores, gráfico de uso, anillo de
  calidad con sus motivos, rankings en cuadrícula y la actividad reciente
  (los 60 eventos más recientes), con el logo de la empresa y numeración de
  páginas.
- **Excel**: hoja *Resumen* con indicadores y rankings, hoja *Uso en el tiempo*
  y hoja *Actividad* con todo el detalle filtrable (hasta 20 000 eventos).
- Los archivos se descargan como `Reporte_Auditoria_AAAA-MM-DD.pdf` y
  `Reporte_Auditoria_AAAA-MM-DD.xlsx` y respetan los filtros aplicados.

## Buzón de sugerencias

Cualquier usuario autenticado puede proponer mejoras desde **Sugerir una
mejora**, en la columna **Accesos y sugerencias** del menú principal.

- **Anónimo**: la sugerencia se guarda sin uid, correo, nombre ni rol. Para
  evitar envíos masivos se permiten 5 sugerencias por usuario cada 24 horas; ese
  conteo vive solo en la memoria del servidor, con una huella que no se puede
  revertir, y se pierde al reiniciarlo.
- **Formulario**: categoría, título (8 a 120 caracteres) y descripción (30 a
  3000 caracteres). Las categorías dependen de los módulos del rol: *Archivos y
  documentos*, *Software y manuales* y *Starlink* solo aparecen si el rol tiene
  ese módulo. Con **Otro** se escribe sobre qué parte del sistema trata (3 a 60
  caracteres).
- **Imágenes opcionales**: hasta 3. El navegador las reduce a 1600 px y las
  vuelve a codificar, lo que elimina sus metadatos (ubicación, cámara). El
  servidor solo acepta JPG, PNG o WebP de hasta 2 MB, comprobando el contenido
  real del archivo. El formulario advierte que no se adjunten capturas con
  credenciales, datos de clientes o datos personales.
- **Borrador**: al cerrar con contenido se pregunta si se desea guardar un
  borrador, seguir escribiendo o descartar. El borrador (solo texto) se guarda
  en el navegador por usuario y se recupera al volver a abrir el buzón.
- **Revisión**: en **Auditoría → Sugerencias** los administradores filtran por
  estado y categoría, amplían las imágenes, cambian el estado (*nueva*, *en
  revisión*, *implementada* o *descartada*) o eliminan la sugerencia junto con
  sus imágenes.
- Datos: colecciones `sugerencias` y `sugerencias_imagenes` de MongoDB.

## Acerca de

La sección **Acerca de** está disponible en la barra lateral para todos los
usuarios autenticados. Presenta:

- Propósito de la plataforma y contexto de uso interno.
- Nombre del sistema: **North Services AI Assistant**.
- Empresa: **North Services & Rental Tools**.
- Versión del sistema: **1.0**.
- Capacidades principales del asistente y módulos.
- Tecnologías utilizadas:
  - **Frontend**: React y Vite.
  - **Backend**: Node.js y Express.
  - **Datos**: Firebase y MongoDB Atlas.
  - **IA**: Gemini.
  - **Integraciones**: Google Drive, Starlink y cPanel/MySQL.
- Créditos de desarrollo y contacto (el nombre del desarrollador enlaza a
  `https://kevinara21.netlify.app/`):
  - `kevinnizama21@gmail.com` (`mailto:`)
  - `+51 970 199 625` (`https://wa.me/51970199625`)

## Sesión, notificaciones y accesibilidad

### Sesión

- La sesión se restaura en el mismo navegador después de una recarga y se
  valida contra el backend.
- La sesión tiene una duración máxima de 60 minutos. Tras 15 minutos sin
  interacción aparece un aviso de inactividad y el cierre automático ocurre
  tras otros 5 minutos si el usuario no vuelve a interactuar.
- La interfaz detecta cuando el navegador pierde conectividad y muestra un
  aviso de que las funciones remotas están pausadas.
- El historial del chat se conserva en el almacenamiento local del navegador,
  separado por usuario.

### Notificaciones

- **Progreso de operaciones**: cargas, reemplazos, restauraciones, eliminaciones,
  publicaciones y otros trabajos largos muestran notificaciones de progreso.
- **Descargas**: muestran un aviso *Descarga en curso* con barra de avance
  (cuando el servidor informa el tamaño) y un botón para cancelar; un segundo
  clic sobre la misma descarga no la repite.
- **Notificaciones en vivo (SSE)**: el frontend se conecta a `GET /api/eventos`
  mediante `EventSource`. Cuando otro usuario sube/edita archivos o recursos,
  los usuarios activos con acceso reciben un toast y una notificación en la
  campana del topbar indicando que deben refrescar la página.
- **Cambios de permisos de un rol**: el aviso solo llega a los usuarios de ese
  rol y a los administradores. Muestra el nombre del rol tal como aparece en la
  barra lateral (por ejemplo, *Ingeniero MWD*) y qué ganó o perdió (módulos y
  categorías). Al recibirlo, el menú vuelve a pedir los permisos y se actualiza
  sin recargar la página.
- Las notificaciones en vivo **no se persisten en base de datos**. Se almacenan
  en `sessionStorage` (`north_ai_notifications`) y se limpian al iniciar o cerrar
  sesión.
- El middleware de autenticación acepta token por `Authorization: Bearer` o por
  query param `?token=` para soportar la conexión SSE del navegador.

### Accesibilidad y responsive

- El frontend adapta el menú y topbar a pantallas pequeñas.
- En **Gestionar usuarios** (móvil y escritorio), textos, selectores y el
  botón **Eliminar** comparten tamaño y altura.
- En **Archivos**, en modo selección se puede marcar un archivo tocando
  cualquier parte de su tarjeta.
- En **Recursos**, cada tarjeta muestra a la derecha los iconos de tipo y la
  versión en columna; autor y acciones quedan alineados abajo.
- En móvil, la etiqueta de sección del topbar se oculta para optimizar espacio.
- Se mantienen controles accesibles y estados legibles para tecnologías de
  asistencia.

## Estructura del repositorio

```text
backend/
  src/
    server.js                    API Express, chat SSE, eventos SSE y rutas de negocio
    db/mongodb.js                Conexiones a MongoDB Atlas
    firebaseAdmin.js             Firebase Admin SDK
    middleware/verifyToken.js    Validación de sesión y carga del perfil
    services/
      documentParser.service.js  Parsing PDF estructurado con alternativa
      ingesta.service.js         Extracción y fragmentación de documentos
      googleDrive.js             Lectura de PDFs de Drive
      inventorySync.service.js   Sincronización y consultas de inventario
      rag.service.js             RAG, versiones y estado activo/inactivo
      ragCategorias.service.js   Categorías, colecciones y permisos RAG
      webEmpresa.service.js      Rastreo/indexación de la web corporativa
      corporateEmail.service.js  SMTP y códigos por correo
      starlinkReminders.service.js Recordatorios de pago
      auditoria.service.js       Registro anónimo de uso, valoraciones y resúmenes
      reportes-auditoria.service.js Reportes de auditoría en Excel y PDF
      sugerencias.service.js     Buzón anónimo de sugerencias e imágenes
    assets/                      Logo de la empresa (SVG y PNG) para los reportes
  storage/                       Archivos publicados y fotos de perfil (no versionados)
  inventory-bridge.php           Puente de lectura del hosting (instalar aparte)
frontend/
  src/
    App.jsx                      Sesión, conectividad, SSE y notificaciones
    components/Dashboard.jsx     Navegación, topbar, campana y módulos
    components/Archivos.jsx      Biblioteca, subida, borradores y versiones
    components/MonitoreoPozos.jsx Enlaces de monitoreo
    components/Perfil.jsx        Perfil, foto, OTP y contraseña de plataforma
    components/AvisosAsistente.jsx Avisos periódicos de ayuda sobre el botón IA
    components/RecordatoriosStarlink.jsx Destinatarios y días de recordatorio
    hooks/useFotoPerfil.js       Carga de la foto de perfil con caché
    hooks/useDescarga.js         Descargas con barra de avance y cancelación
    hooks/useConexion.js         Detección de conexión al servidor
    components/BuzonSugerencias.jsx Formulario anónimo de sugerencias y borrador
    components/SugerenciasAuditoria.jsx Revisión de sugerencias en Auditoría
    components/CalidadAsistente.jsx Calidad de las respuestas (últimos 30 días)
    components/GraficaUsoAuditoria.jsx Gráfico de uso en el tiempo
    components/Recursos.jsx      Catálogo, descargas y versiones
    components/SubirRecursos.jsx Publicación administrativa de recursos
    pages/Chatbot.jsx            Chat SSE, fuentes y voz
    pages/GestionConocimiento.jsx Categorías, roles, RAG y sincronizaciones
    pages/GestionFacturacion.jsx Administración Starlink
    pages/GestionAuditoria.jsx   Auditoría: uso, calidad, reportes y sugerencias
    pages/GestionUsuarios.jsx    Administración de usuarios
    pages/InformacionSistema.jsx Página informativa del sistema
    pages/Papelera.jsx           Restauración y eliminación
```

## Configuración y ejecución local

### Requisitos externos

Antes de ejecutar el sistema se deben provisionar Firebase Authentication y
Firestore, MongoDB Atlas, las APIs/modelos configurados y, para las funciones
que se quieran habilitar, Google Drive, el puente PHP del hosting, SMTP e
Infobip. El backend usa credenciales administrativas de Firebase y Google
Application Default Credentials según el entorno.

### Variables de entorno

Configura las variables en archivos locales ignorados por Git o en el gestor
seguro de secretos del entorno de despliegue. No guardes los valores en el
repositorio.

**Frontend**

- `VITE_API_URL`: origen del backend; vacío utiliza rutas relativas al mismo
  origen.
- `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`,
  `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`,
  `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID` y, si aplica,
  `VITE_FIREBASE_MEASUREMENT_ID`: configuración del cliente Firebase.

**Backend: servicios esenciales y opcionales**

- `MONGODB_URI`: conexión de MongoDB Atlas.
- `GOOGLE_APPLICATION_CREDENTIALS`: credenciales administradas de Google
  cuando el entorno las requiera.
- `GEMINI_API_KEY` y opcionalmente `GEMINI_API_KEY_FALLBACK`: claves disponibles
  para generación, embeddings y parsing.
- `GEMINI_CHAT_MODEL`, `GEMINI_PARSER_MODELOS`,
  `PARSER_ESTRUCTURADO` y variables `GEMINI_PARSER_*`: selección y límites de
  los modelos de chat y parsing.
- `OLLAMA_BASE_URL`, `OLLAMA_API_KEY`, `OLLAMA_MODEL`,
  `OLLAMA_TIMEOUT_MS`, `OLLAMA_MAX_TOKENS`: proveedor alternativo Ollama.
- `RAG_SCORE_THRESHOLD`, `RAG_LIMIT`, `RAG_NUM_CANDIDATES` y
  `EMBEDDING_CONCURRENCY`: controles de búsqueda e indexación RAG.
- `DRIVE_FOLDER_OPERACIONES`, `DRIVE_MAX_ARCHIVOS`, `DRIVE_INLINE_MAX_BYTES`,
  `DRIVE_TEXTO_MAX_CHARS`, `DRIVE_TIMEOUT_MS`, `DRIVE_TIMEOUT_PDF_MS` y
  `DRIVE_CACHE_TTL_MS`: lectura de reportes de Drive.
- `INVENTORY_BRIDGE_URL` e `INVENTORY_BRIDGE_TOKEN`: acceso al puente del
  hosting. El puente requiere su propia configuración privada de conexión a
  las bases MySQL/MariaDB de origen.
- `CPANEL_MAIL_HOST`, `CPANEL_MAIL_PORT`, `CPANEL_MAIL_SECURE`,
  `CPANEL_MAIL_USER`, `CPANEL_MAIL_PASS`, `CPANEL_MAIL_FROM_NAME` y
  `CPANEL_MAIL_FROM_EMAIL`: salida de correo SMTP.
- `INFOBIP_API_KEY`, `INFOBIP_BASE_URL`, `INFOBIP_SMS_SENDER`,
  `INFOBIP_WHATSAPP_SENDER` y variables de plantilla/idioma de WhatsApp:
  proveedor de OTP por SMS/WhatsApp.
- `OTP_DESTINATION`: configuración del destino de verificación del backend.
- `WEB_EMPRESA_URL`, `WEB_EMPRESA_MAX_PAGINAS`, `WEB_EMPRESA_MAX_FRAGMENTOS`
  y `WEB_EMPRESA_UMBRAL`: rastreo del sitio institucional.
- `PORT`, `HOST` y `NODE_ENV`: servidor y entorno.

Consulta el código de cada servicio para otros límites opcionales o valores por
defecto. No publiques archivos privados de cuentas de servicio, `.env`, tokens
del puente, contraseñas SMTP ni claves de API.

### Instalar y ejecutar

En terminales separadas:

```sh
cd backend
npm install
npm run dev
```

```sh
cd frontend
npm install
npm run dev
```

Para compilar y revisar el frontend:

```sh
cd frontend
npm run build
npm run lint
```

El backend se inicia con `npm start` en producción. El script `npm test` del
backend es actualmente un marcador sin suite de pruebas configurada.

### Puente PHP del hosting

Instala `backend/inventory-bridge.php` en el hosting cPanel con PHP y extensión
MySQLi disponibles. Configura su token y las dos conexiones a las bases de
origen en un archivo privado no accesible desde Git ni desde el directorio
público web. El puente admite únicamente `GET`, requiere token, permite solo
los tipos `mwd` y `motores`, usa HTTPS fuera de localhost y rechaza fuentes con
más de 10.000 filas por consulta.

Después configura en el backend la URL HTTPS instalada y el mismo token.
Prueba cada tipo y valida la respuesta JSON antes de iniciar la sincronización
desde el panel. No coloques credenciales MySQL en el archivo PHP público.

## API del backend: grupos principales

La API se encuentra en `backend/src/server.js`. Las rutas protegidas esperan el
token de Firebase en `Authorization: Bearer <token>`; los endpoints
administrativos comprueban el rol desde el backend. Para SSE por `EventSource`,
`verifyToken` también acepta `?token=`.

| Grupo | Rutas representativas | Uso |
|---|---|---|
| Perfil y cuenta | `GET/PUT /api/perfil`, `POST /api/password/solicitar`, `POST /api/password/restablecer`, `PUT /api/password/cambiar` | Validar sesión, actualizar perfil y credenciales |
| Foto de perfil | `GET/PUT/DELETE /api/perfil/foto` | Ver, subir o quitar la foto propia |
| Verificación | `POST /api/otp/solicitar`, `POST /api/otp/verificar` | Enviar y validar códigos |
| Chat | `POST /api/chat` | Respuesta SSE del asistente |
| Eventos en vivo | `GET /api/eventos` | SSE para notificaciones en tiempo real a usuarios activos |
| Documentos | `POST/GET /api/archivos`, `GET /api/archivos/:id/download`, `POST /api/archivos/lote/eliminar` | Biblioteca, descargas y papelera |
| Versiones de archivos | `GET /api/archivos/:id/versiones`, `PUT /api/archivos/:id/versiones/:versionId/activar`, `DELETE /api/archivos/:id/versiones/:versionId` | Historial, activación y eliminación de versiones |
| Categorías y permisos | `GET/POST /api/rag/categorias`, `/api/admin/rag/categorias`, `/api/admin/rag/permisos` | Consulta y administración de fuentes y permisos |
| Roles | `DELETE /api/admin/rag/permisos/:rol` | Eliminar rol; admite migración de usuarios a otro rol |
| Papelera | `GET /api/papelera`, `/api/papelera/lote/restaurar`, `/api/papelera/lote/definitivo` | Restauración y borrado |
| Inventarios | `/api/admin/sync/inventario-mwd`, `/api/admin/sync/inventario-motores`, `/api/admin/sync/inventarios/estado` | Sincronización y estado |
| Web institucional | `/api/admin/web-empresa/actualizar`, `/api/admin/web-empresa/estado`, `PUT /api/admin/web-empresa` | Actualización de contenido institucional e interruptor de la fuente |
| Google Drive | `GET /api/config/drive`, `PUT /api/admin/drive` | Interruptor global de Drive para el asistente |
| Recursos | `GET /api/recursos`, `/api/admin/upload-recurso-unificado` | Catálogo y publicación administrativa |
| Versiones de recursos | `GET/POST /api/recursos/:id/versiones`, `PUT /api/recursos/:id/versiones/:versionId/activar`, `DELETE /api/recursos/:id/versiones/:versionId` | Historial, publicación, activación y eliminación |
| Monitoreo | `GET/POST /api/monitoreo`, `PUT/DELETE /api/monitoreo/:id` | Enlaces compartidos |
| Starlink | `/api/admin/starlink`, `/api/admin/starlink/sync-mongodb` | Registros, actualización y sincronización |
| Recordatorios Starlink | `GET /api/admin/starlink/recordatorios/destinatarios`, `PUT .../destinatarios/:uid`, `POST .../destinatarios/:uid/enviar` | Destinatarios, días de aviso y envío inmediato |
| Usuarios | `/api/admin/usuarios`, `PUT /api/admin/usuarios/:uid` | Administración de cuenta, rol y estado |
| Valoraciones | `PUT /api/consultas/:id/valoracion` | Marcar una respuesta como útil o no útil (anónimo) |
| Calidad del asistente | `GET /api/asistente/calidad` | Porcentaje de respuestas útiles de los últimos 30 días |
| Auditoría | `GET /api/admin/auditoria/resumen`, `GET /api/admin/auditoria/eventos`, `GET /api/admin/auditoria/reporte/:formato` (`pdf` o `excel`) | Indicadores, detalle y reportes |
| Sugerencias | `POST /api/sugerencias`, `GET /api/admin/sugerencias`, `PATCH/DELETE /api/admin/sugerencias/:id`, `GET /api/admin/sugerencias/imagenes/:id` | Envío anónimo, revisión, estado e imágenes |

La lista es una guía de grupos funcionales, no sustituye el contrato de cada
ruta ni documenta todos sus parámetros.

## Límites y responsabilidades

- El asistente consulta las fuentes disponibles; no reemplaza los sistemas de
  operación ni garantiza que un documento o inventario esté actualizado.
- La actualización de inventarios y de la web institucional es una acción
  administrativa; los inventarios no se escriben de vuelta desde esta
  aplicación.
- La integración de Drive es de lectura; el enlace del dashboard permite
  acceso directo según permisos de Google del usuario.
- El uso y disponibilidad de Gemini, Google Drive, Firebase, Atlas, Infobip,
  SMTP, Ollama y cPanel dependen de cuotas, permisos, configuración y red.
- El sistema no cambia contraseñas de cPanel ni credenciales de bases de datos
  del hosting desde el perfil de usuario.
- El módulo de Starlink administra los datos que la empresa registra; no
  inicia sesión en el portal del proveedor ni consulta facturas externas.
- La papelera de la aplicación retiene archivos por 30 días; no es un respaldo
  independiente del servidor.
- Las versiones anteriores de archivos/recursos se aíslan de la UI y del RAG,
  pero su gestión depende del flujo de versiones implementado; no sustituyen una
  estrategia de respaldo externo.
- Las notificaciones en vivo se entregan por SSE a sesiones activas y se guardan
  temporalmente en `sessionStorage`; no son un historial persistente en servidor.
- La implementación no incluye clasificación automática de PDFs al subirlos.
- La auditoría y el buzón son anónimos por diseño: no permiten saber quién hizo
  una consulta, una descarga, una valoración o una sugerencia. El anonimato no
  impide que alguien se identifique por lo que escribe o adjunta.
