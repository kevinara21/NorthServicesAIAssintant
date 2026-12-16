'use strict';

const crypto = require('crypto');
const { enviarCorreoCorporativo } = require('./corporateEmail.service');

const ZONA_HORARIA = 'America/Lima';
const INTERVALO_REVISION_MS = 30 * 60 * 1000;
const VIGENCIA_RECLAMO_MS = 15 * 60 * 1000;
const COLECCION_RECORDATORIOS = 'recordatoriosStarlink';
const VENTANA_MANUAL_DIAS = 15;

function fechaLocal(fecha = new Date()) {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(fecha);
  const valores = Object.fromEntries(partes.map(({ type, value }) => [type, value]));
  return `${valores.year}-${valores.month}-${valores.day}`;
}

function sumarDias(fecha, cantidad) {
  const [anio, mes, dia] = fecha.split('-').map(Number);
  const resultado = new Date(Date.UTC(anio, mes - 1, dia + cantidad));
  return resultado.toISOString().slice(0, 10);
}

function diaDePagoEnFecha(fecha, diaPago) {
  const [anio, mes] = fecha.split('-').map(Number);
  const ultimoDia = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return `${fecha.slice(0, 7)}-${String(Math.min(diaPago, ultimoDia)).padStart(2, '0')}`;
}

// Un Starlink inactivo ya no se paga: no entra en ningún correo, ni automático
// ni manual. Se aceptan también valores de texto por registros antiguos.
function estaInactivo(pozo) {
  const valor = pozo?.estadoActivo;
  if (valor === false || valor === 0) return true;
  return typeof valor === 'string' && ['false', 'inactivo', 'no', '0'].includes(valor.trim().toLowerCase());
}

function normalizarDiaPago(valor) {
  const dia = Number.parseInt(valor, 10);
  return Number.isInteger(dia) && dia >= 1 && dia <= 31 ? dia : null;
}

function escaparHtml(valor) {
  return String(valor ?? '').replace(/[&<>"']/g, (caracter) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[caracter]);
}

// `dias` positivo: faltan N días; 0: vence hoy; negativo: venció hace N días.
function textoPlazo(dias) {
  if (dias === 0) return 'Vence hoy';
  if (dias === 1) return 'Vence mañana';
  if (dias > 1) return `Vence en ${dias} días`;
  if (dias === -1) return 'Venció ayer';
  return `Venció hace ${Math.abs(dias)} días`;
}

function formatearFecha(fecha) {
  const [anio, mes, dia] = fecha.split('-').map(Number);
  return new Intl.DateTimeFormat('es-PE', {
    timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(Date.UTC(anio, mes - 1, dia)));
}

function formatearMonto(monto) {
  return `S/ ${Number(monto || 0).toFixed(2)}`;
}

// Tarjeta de un equipo, con el mismo lenguaje visual del correo OTP:
// fondo gris claro, bordes redondeados y el dato clave en rojo corporativo.
function tarjetaEquipoHtml({ pozo, fechaVencimiento, dias }) {
  const vencido = dias < 0;
  const etiquetaFondo = vencido ? '#DD2226' : dias <= 1 ? '#111111' : '#4b5563';
  const fila = (etiqueta, valor) => `
                      <tr>
                        <td style="padding:4px 0;font-size:13px;color:#6b7280;width:140px;vertical-align:top;">${etiqueta}</td>
                        <td style="padding:4px 0;font-size:13px;color:#111111;font-weight:600;word-break:break-word;">${escaparHtml(valor)}</td>
                      </tr>`;

  return `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;margin:0 0 14px 0;">
                <tr>
                  <td style="background:#f5f6f6;border-radius:10px;padding:18px 20px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;">
                      <tr>
                        <td style="vertical-align:top;">
                          <div style="font-size:17px;line-height:1.3;font-weight:700;color:#111111;">${escaparHtml(pozo.nombrePozo || pozo.ubicacion || 'Sin ubicación')}</div>
                          <div style="margin-top:6px;">
                            <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${etiquetaFondo};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:0.3px;text-transform:uppercase;">${escaparHtml(textoPlazo(dias))}</span>
                          </div>
                        </td>
                        <td align="right" class="monto" style="vertical-align:top;font-size:26px;line-height:1.2;font-weight:700;color:#DD2226;white-space:nowrap;">${escaparHtml(formatearMonto(pozo.monto))}</td>
                      </tr>
                    </table>
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;margin-top:14px;border-top:1px solid #e5e7eb;padding-top:10px;">${
                      fila('Fecha de pago', formatearFecha(fechaVencimiento))
                    }${fila('Código KIT', pozo.codigoKit || pozo.id || 'Sin código')
                    }${fila('Serie de antena', pozo.serieAntena || pozo.codigo4Pba || 'Sin serie')
                    }${fila('Correo de la cuenta', pozo.correo || 'Sin correo registrado')
                    }${pozo.comentario ? fila('Comentario', pozo.comentario) : ''}
                    </table>
                  </td>
                </tr>
              </table>`;
}

function seccionHtml(titulo, avisos) {
  if (!avisos.length) return '';
  return `
              <h2 style="margin:26px 0 12px 0;padding:0;font-size:16px;line-height:1.4;font-weight:700;color:#111111;">${escaparHtml(titulo)}</h2>
              ${avisos.map(tarjetaEquipoHtml).join('')}`;
}

// `avisos` es una lista de { pozo, fechaVencimiento, dias }. Un mismo correo
// puede juntar pagos vencidos y próximos, según los periodos que la persona
// eligió.
function construirCorreo(avisos, { nombre = '' } = {}) {
  const ordenar = (lista) => [...lista].sort((a, b) => a.dias - b.dias
    || String(a.pozo.nombrePozo || '').localeCompare(String(b.pozo.nombrePozo || '')));
  const vencidos = ordenar(avisos.filter(({ dias }) => dias < 0));
  const proximos = ordenar(avisos.filter(({ dias }) => dias >= 0));
  const total = avisos.reduce((suma, { pozo }) => suma + Number(pozo.monto || 0), 0);
  const unico = avisos.length === 1 ? avisos[0] : null;

  let asunto;
  if (unico) {
    const lugar = unico.pozo.nombrePozo || unico.pozo.codigoKit || 'Starlink';
    asunto = unico.dias < 0
      ? `Pago vencido de Starlink: ${lugar} (${textoPlazo(unico.dias).toLowerCase()})`
      : `Recordatorio de pago Starlink: ${lugar} (${textoPlazo(unico.dias).toLowerCase()})`;
  } else if (vencidos.length && proximos.length) {
    asunto = `Starlink: ${vencidos.length} pago(s) vencido(s) y ${proximos.length} por vencer`;
  } else if (vencidos.length) {
    asunto = `Starlink: ${vencidos.length} pagos vencidos sin registrar`;
  } else {
    asunto = `Starlink: ${proximos.length} pagos por vencer`;
  }
  asunto += ' - North Services AI Assistant';

  const titulo = vencidos.length ? 'Pagos de Starlink pendientes' : 'Recordatorio de pago Starlink';
  const nom = escaparHtml(nombre);
  const intro = vencidos.length
    ? 'hay pagos de Starlink cuya fecha ya pasó y todavía no figuran como pagados en el sistema.'
    : 'te recordamos los próximos pagos de los equipos Starlink.';

  const lineaTexto = ({ pozo, fechaVencimiento, dias }) => [
    `- ${pozo.nombrePozo || pozo.ubicacion || 'Sin ubicación'} · ${textoPlazo(dias)} (${fechaVencimiento})`,
    `  Monto: ${formatearMonto(pozo.monto)} · KIT: ${pozo.codigoKit || pozo.id || 'Sin código'} · Serie: ${pozo.serieAntena || 'Sin serie'}`,
    `  Correo de la cuenta: ${pozo.correo || 'Sin correo registrado'}${pozo.comentario ? `\n  Comentario: ${pozo.comentario}` : ''}`,
  ].join('\n');
  const texto = [
    `Hola${nombre ? ` ${nombre}` : ''}, ${intro}`,
    vencidos.length ? `\nPAGOS VENCIDOS\n${vencidos.map(lineaTexto).join('\n\n')}` : '',
    proximos.length ? `\nPRÓXIMOS VENCIMIENTOS\n${proximos.map(lineaTexto).join('\n\n')}` : '',
    `\nTotal: ${formatearMonto(total)}`,
    '\nCuando registres el pago en Administración > Pagos de Starlink dejarás de recibir avisos de ese equipo.',
    'Puedes cambiar cuándo recibes estos correos en el botón "Recordatorios por correo" de esa misma sección.',
  ].filter(Boolean).join('\n');

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escaparHtml(titulo)}</title>
  <style>
    @media only screen and (max-width: 480px) {
      .outer-pad { padding: 16px 8px !important; }
      .head-pad  { padding: 22px 16px !important; }
      .body-pad  { padding: 26px 18px !important; }
      .foot-pad  { padding: 18px 20px !important; }
      .brand     { font-size: 18px !important; white-space: normal !important; }
      .monto     { font-size: 20px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#eef1f0;font-family:Arial,Helvetica,sans-serif;color:#111111;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#eef1f0;">
    <tr>
      <td align="center" class="outer-pad" style="padding:32px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:720px;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 6px 24px rgba(0,0,0,0.08);">
          <tr>
            <td align="center" class="head-pad" style="background:#111111;padding:28px 32px;text-align:center;">
              <div class="brand" style="font-size:22px;line-height:1.2;font-weight:700;letter-spacing:0.6px;color:#ffffff;white-space:nowrap;">North <span style="color:#DD2226;">Services</span> <span style="color:#a8a8a8;">AI Assistant</span></div>
            </td>
          </tr>
          <tr>
            <td class="body-pad" style="padding:36px 32px 34px 32px;">
              <h1 style="margin:0 0 14px 0;padding:0;font-size:25px;line-height:1.3;font-weight:700;color:#111111;">${escaparHtml(titulo)}</h1>
              <p style="margin:0 0 8px 0;padding:0;font-size:15px;line-height:1.7;color:#4b5563;">Hola${nom ? ` <strong style="color:#111111;">${nom}</strong>` : ''}, ${escaparHtml(intro)}</p>
              ${seccionHtml('Pagos vencidos', vencidos)}
              ${seccionHtml('Próximos vencimientos', proximos)}
              ${avisos.length > 1 ? `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;margin:6px 0 24px 0;">
                <tr>
                  <td style="padding:14px 20px;border:1px dashed #d1d5db;border-radius:10px;font-size:14px;color:#4b5563;">Total de este aviso</td>
                  <td align="right" style="padding:14px 20px;font-size:22px;font-weight:700;color:#DD2226;white-space:nowrap;">${escaparHtml(formatearMonto(total))}</td>
                </tr>
              </table>` : '<div style="height:10px;line-height:10px;">&nbsp;</div>'}
              <p style="margin:0 0 14px 0;padding:0;font-size:13px;line-height:1.7;color:#4b5563;">Cuando registres el pago en <strong style="color:#111111;">Administración &gt; Pagos de Starlink</strong> dejarás de recibir avisos de ese equipo.</p>
              <p style="margin:0;padding:0;font-size:13px;line-height:1.7;color:#4b5563;">Puedes cambiar cuándo recibes estos correos desde el botón <strong style="color:#111111;">Recordatorios por correo</strong> de esa misma sección. Si necesitas ayuda, escribe a <a href="mailto:soporte@northservices.com.pe" style="color:#DD2226;text-decoration:none;font-weight:600;">soporte@northservices.com.pe</a>.</p>
            </td>
          </tr>
          <tr>
            <td align="center" class="foot-pad" style="background:#111111;padding:22px 32px;text-align:center;">
              <div style="font-size:11px;line-height:1.6;color:#888888;text-align:center;">© ${new Date().getFullYear()} North Services AI Assistant &nbsp;·&nbsp; Mensaje automático. Por favor, no responder.</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { asunto, texto, html };
}

// ------------------------------------------------------------
// DESTINATARIOS Y PREFERENCIAS
// ------------------------------------------------------------
// Reciben avisos los usuarios activos que son Administrador o cuyo rol tiene
// habilitado el módulo Starlink. Cada uno guarda en Firestore si quiere
// recibirlos y cuándo:
//   - diasAnticipacion: días ANTES del vencimiento (0 = el mismo día).
//   - diasDespues: días DESPUÉS del vencimiento, solo si sigue sin pagarse.
// Una lista vacía significa "Nunca" para ese tipo de aviso. Sin preferencia
// guardada: un día antes y un día después (si no se pagó).

const COLECCION_PREFERENCIAS = 'preferenciasRecordatorioStarlink';
const DIAS_ANTICIPACION_PERMITIDOS = [0, 1, 2, 3, 5, 7, 10, 15];
const DIAS_DESPUES_PERMITIDOS = [1, 2, 3, 5, 7, 10, 15];
const PREFERENCIA_POR_DEFECTO = Object.freeze({ activo: true, diasAnticipacion: [1], diasDespues: [1] });
const PATRON_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Devuelve la lista limpia, [] si es "Nunca" o null si el valor no es válido.
function normalizarListaDias(valor, permitidos) {
  if (!Array.isArray(valor)) return null;
  const dias = [...new Set(valor.map((dia) => Number(dia)))];
  if (dias.some((dia) => !permitidos.includes(dia))) return null;
  return dias.sort((a, b) => b - a);
}

function normalizarPreferencia(datos) {
  return {
    activo: typeof datos?.activo === 'boolean' ? datos.activo : PREFERENCIA_POR_DEFECTO.activo,
    diasAnticipacion: normalizarListaDias(datos?.diasAnticipacion, DIAS_ANTICIPACION_PERMITIDOS)
      ?? [...PREFERENCIA_POR_DEFECTO.diasAnticipacion],
    diasDespues: normalizarListaDias(datos?.diasDespues, DIAS_DESPUES_PERMITIDOS)
      ?? [...PREFERENCIA_POR_DEFECTO.diasDespues],
  };
}

// Un ciclo con vencimiento `fechaVencimiento` está pagado si el pozo figura
// como pagado y el último pago es posterior al vencimiento anterior. Así un
// pago del mes pasado no cuenta para el ciclo actual.
function fechaComoTexto(valor) {
  if (!valor) return '';
  if (typeof valor === 'string') return valor.slice(0, 10);
  const fecha = typeof valor.toDate === 'function' ? valor.toDate() : valor;
  return fecha instanceof Date && !Number.isNaN(fecha.getTime()) ? fechaLocal(fecha) : '';
}

function vencimientoAnterior(fechaVencimiento, diaPago) {
  const [anio, mes] = fechaVencimiento.split('-').map(Number);
  const primeroMesAnterior = new Date(Date.UTC(anio, mes - 2, 1)).toISOString().slice(0, 10);
  return diaDePagoEnFecha(primeroMesAnterior, diaPago);
}

function cicloPagado(pozo, fechaVencimiento, diaPago) {
  // Monto 0: no hay nada que cobrar, así que no se envían recordatorios.
  if ((Number(pozo.monto) || 0) <= 0) return true;
  if (pozo.estadoPago !== 'pagado') return false;
  const ultimoPago = fechaComoTexto(pozo.fechaUltimoPago);
  return Boolean(ultimoPago) && ultimoPago > vencimientoAnterior(fechaVencimiento, diaPago);
}

// Estado de pago "hoy" para el panel, con la MISMA regla que los correos: el
// ciclo vigente es el próximo vencimiento (hoy incluido) y está pagado si el
// último pago es posterior al vencimiento anterior. Así panel y recordatorios
// no pueden discrepar.
function estadoPagoActual(pozo, hoy = fechaLocal()) {
  if ((Number(pozo?.monto) || 0) <= 0) return 'pagado';
  const diaPago = normalizarDiaPago(pozo?.diaPago || pozo?.fechaPago);
  if (!diaPago) return 'no_pagado';
  let vencimiento = diaDePagoEnFecha(hoy, diaPago);
  if (vencimiento < hoy) {
    const [anio, mes] = hoy.split('-').map(Number);
    vencimiento = diaDePagoEnFecha(new Date(Date.UTC(anio, mes, 1)).toISOString().slice(0, 10), diaPago);
  }
  return cicloPagado(pozo, vencimiento, diaPago) ? 'pagado' : 'no_pagado';
}

function esAdministradorRol(rol) {
  return String(rol || '').trim().toLowerCase() === 'administrador';
}

// Devuelve todos los usuarios con acceso al módulo Starlink, con su
// preferencia ya resuelta. `puedeAccederModulo(rol)` decide el acceso por rol.
async function listarDestinatarios(db, puedeAccederModulo) {
  const [usuariosSnapshot, preferenciasSnapshot] = await Promise.all([
    db.collection('users').get(),
    db.collection(COLECCION_PREFERENCIAS).get(),
  ]);

  const preferencias = new Map(preferenciasSnapshot.docs.map((documento) => [documento.id, documento.data()]));
  const accesoPorRol = new Map();
  const destinatarios = [];

  for (const documento of usuariosSnapshot.docs) {
    const usuario = documento.data();
    const email = typeof usuario.email === 'string' ? usuario.email.trim().toLowerCase() : '';
    if (usuario.eliminado === true || usuario.estado !== 'activo' || !PATRON_CORREO.test(email)) continue;

    const rol = String(usuario.rol || '').trim().toLowerCase();
    const administrador = esAdministradorRol(rol);
    if (!administrador) {
      if (!accesoPorRol.has(rol)) accesoPorRol.set(rol, rol ? await puedeAccederModulo(rol) : false);
      if (!accesoPorRol.get(rol)) continue;
    }

    destinatarios.push({
      uid: documento.id,
      email,
      nombre: [usuario.nombre, usuario.apellido].filter(Boolean).join(' ').trim(),
      rol: String(usuario.rol || '').trim(),
      esAdministrador: administrador,
      ...normalizarPreferencia(preferencias.get(documento.id)),
    });
  }

  return destinatarios.sort((a, b) => Number(b.esAdministrador) - Number(a.esAdministrador)
    || (a.nombre || a.email).localeCompare(b.nombre || b.email));
}

async function guardarPreferencia(db, uid, { activo, diasAnticipacion, diasDespues }, actualizadoPor) {
  const cambios = { actualizadoEn: new Date(), actualizadoPor: actualizadoPor || null };
  const invalido = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });

  if (activo !== undefined) {
    if (typeof activo !== 'boolean') throw invalido('El campo "activo" debe ser verdadero o falso.');
    cambios.activo = activo;
  }
  if (diasAnticipacion !== undefined) {
    const dias = normalizarListaDias(diasAnticipacion, DIAS_ANTICIPACION_PERMITIDOS);
    if (!dias) throw invalido('El periodo de aviso antes del vencimiento no es válido.');
    cambios.diasAnticipacion = dias;
  }
  if (diasDespues !== undefined) {
    const dias = normalizarListaDias(diasDespues, DIAS_DESPUES_PERMITIDOS);
    if (!dias) throw invalido('El periodo de aviso después del vencimiento no es válido.');
    cambios.diasDespues = dias;
  }

  const referencia = db.collection(COLECCION_PREFERENCIAS).doc(uid);
  await referencia.set(cambios, { merge: true });
  const documento = await referencia.get();
  return normalizarPreferencia(documento.data());
}

async function reclamarRecordatorio(db, clave) {
  const referencia = db.collection(COLECCION_RECORDATORIOS).doc(clave);
  return db.runTransaction(async (transaccion) => {
    const documento = await transaccion.get(referencia);
    if (documento.exists) {
      const datos = documento.data();
      const creadoEn = typeof datos.creadoEn?.toDate === 'function'
        ? datos.creadoEn.toDate()
        : datos.creadoEn;
      const reclamoVigente = datos.estado === 'enviando'
        && creadoEn instanceof Date
        && Date.now() - creadoEn.getTime() < VIGENCIA_RECLAMO_MS;
      if (datos.estado === 'enviado' || reclamoVigente) return null;

      transaccion.update(referencia, { estado: 'enviando', creadoEn: new Date() });
      return referencia;
    }

    transaccion.create(referencia, {
      estado: 'enviando',
      creadoEn: new Date(),
    });
    return referencia;
  });
}

async function liberarRecordatorio(referencia) {
  if (!referencia) return;
  await referencia.delete();
}

function crearServicioRecordatorios({
  db,
  enviarCorreo = enviarCorreoCorporativo,
  reloj = () => new Date(),
  puedeAccederModulo = async () => false,
}) {
  let revisionEnCurso = false;

  async function enviarADestinatario(destinatario, pozos, hoy) {
    // `dias` positivo o cero: faltan N días; negativo: venció hace N días.
    const plazos = [
      ...destinatario.diasAnticipacion,
      ...destinatario.diasDespues.map((dia) => -dia),
    ];
    const avisos = [];
    for (const dias of plazos) {
      const fechaVencimiento = sumarDias(hoy, dias);
      for (const pozo of pozos) {
        const diaPago = normalizarDiaPago(pozo.diaPago || pozo.fechaPago);
        if (diaDePagoEnFecha(fechaVencimiento, diaPago) !== fechaVencimiento) continue;
        // Ni el aviso previo ni el de vencido tienen sentido si ese ciclo ya
        // se registró como pagado.
        if (cicloPagado(pozo, fechaVencimiento, diaPago)) continue;
        avisos.push({ pozo, fechaVencimiento, dias });
      }
    }
    if (!avisos.length) return 0;

    // Una clave por persona, equipo, vencimiento y anticipación: el aviso de
    // 3 días antes y el de 1 día antes se envían una sola vez cada uno.
    const reclamados = [];
    for (const aviso of avisos) {
      const codigo = String(aviso.pozo.codigoKit || aviso.pozo.id);
      const clave = crypto.createHash('sha256')
        .update(`${destinatario.uid}:${codigo}:${aviso.fechaVencimiento}:${aviso.dias}`)
        .digest('hex');
      const referencia = await reclamarRecordatorio(db, clave);
      if (referencia) reclamados.push({ ...aviso, referencia });
    }
    if (!reclamados.length) return 0;

    try {
      const resultado = await enviarCorreo({
        para: destinatario.email,
        ...construirCorreo(reclamados, { nombre: destinatario.nombre }),
      });
      if (!resultado.ok) throw new Error(resultado.error || 'No se pudo enviar el correo.');

      const lote = db.batch();
      for (const { referencia } of reclamados) {
        lote.update(referencia, {
          estado: 'enviado',
          enviadoEn: new Date(),
          uid: destinatario.uid,
          messageId: resultado.messageId || null,
        });
      }
      await lote.commit();
      return reclamados.length;
    } catch (error) {
      await Promise.all(reclamados.map(({ referencia }) => liberarRecordatorio(referencia)));
      throw error;
    }
  }

  // Envío manual desde el panel: junta los pagos pendientes de los próximos
  // 15 días y los vencidos de los últimos 15 días sin pagar. No usa ni marca
  // las claves de los envíos automáticos, así que no los reemplaza.
  async function enviarManual(uid) {
    const destinatario = (await listarDestinatarios(db, puedeAccederModulo))
      .find((item) => item.uid === uid);
    if (!destinatario) {
      throw Object.assign(new Error('Ese usuario no tiene acceso activo al módulo Starlink.'), { status: 404 });
    }

    const hoy = fechaLocal(reloj());
    const pozosSnapshot = await db.collection('facturacionStarlink').get();
    const avisos = [];
    for (const documento of pozosSnapshot.docs) {
      const pozo = { id: documento.id, ...documento.data() };
      const diaPago = normalizarDiaPago(pozo.diaPago || pozo.fechaPago);
      if (estaInactivo(pozo) || diaPago === null) continue;
      for (let dias = -VENTANA_MANUAL_DIAS; dias <= VENTANA_MANUAL_DIAS; dias += 1) {
        const fechaVencimiento = sumarDias(hoy, dias);
        if (diaDePagoEnFecha(fechaVencimiento, diaPago) !== fechaVencimiento) continue;
        if (cicloPagado(pozo, fechaVencimiento, diaPago)) continue;
        avisos.push({ pozo, fechaVencimiento, dias });
      }
    }

    if (!avisos.length) return { enviado: false, email: destinatario.email, cantidad: 0 };

    const resultado = await enviarCorreo({
      para: destinatario.email,
      ...construirCorreo(avisos, { nombre: destinatario.nombre }),
    });
    if (!resultado.ok) throw new Error(resultado.error || 'No se pudo enviar el correo.');
    console.log(`[STARLINK] Aviso manual enviado a ${destinatario.email} con ${avisos.length} pago(s).`);
    return { enviado: true, email: destinatario.email, cantidad: avisos.length };
  }

  async function revisar() {
    if (revisionEnCurso) return;
    revisionEnCurso = true;

    try {
      const hoy = fechaLocal(reloj());
      const pozosSnapshot = await db.collection('facturacionStarlink').get();
      const pozos = pozosSnapshot.docs
        .map((documento) => ({ id: documento.id, ...documento.data() }))
        .filter((pozo) => !estaInactivo(pozo)
          && normalizarDiaPago(pozo.diaPago || pozo.fechaPago) !== null);
      if (!pozos.length) return;

      const destinatarios = (await listarDestinatarios(db, puedeAccederModulo))
        .filter((destinatario) => destinatario.activo);
      if (!destinatarios.length) {
        console.warn('[STARLINK] No hay destinatarios activos para los recordatorios; se reintentará en la siguiente revisión.');
        return;
      }

      // Cada persona se procesa por separado: si falla el envío a una, las
      // demás reciben su aviso y la fallida se reintenta en la próxima revisión.
      for (const destinatario of destinatarios) {
        try {
          const enviados = await enviarADestinatario(destinatario, pozos, hoy);
          if (enviados) {
            console.log(`[STARLINK] Aviso enviado a ${destinatario.email} con ${enviados} vencimiento(s).`);
          }
        } catch (error) {
          console.error(`[STARLINK] No se pudo avisar a ${destinatario.email}:`, error.message);
        }
      }
    } catch (error) {
      console.error('[STARLINK] Error al revisar recordatorios de vencimiento:', error.message);
    } finally {
      revisionEnCurso = false;
    }
  }

  function iniciar() {
    revisar();
    const intervalo = setInterval(revisar, INTERVALO_REVISION_MS);
    if (typeof intervalo.unref === 'function') intervalo.unref();
    return intervalo;
  }

  return { revisar, iniciar, enviarManual };
}

module.exports = {
  crearServicioRecordatorios,
  listarDestinatarios,
  guardarPreferencia,
  DIAS_ANTICIPACION_PERMITIDOS,
  DIAS_DESPUES_PERMITIDOS,
  estaInactivo,
  estadoPagoActual,
  fechaLocal,
};
