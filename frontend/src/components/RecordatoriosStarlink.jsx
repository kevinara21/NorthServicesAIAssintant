import { useEffect, useRef, useState } from 'react';
import { FiRefreshCw, FiSend, FiX } from 'react-icons/fi';
import { apiJson } from '../services/api';
import { useNotification } from '../context/NotificationContext';

function etiquetaAntes(dias) {
  if (dias === 0) return 'El mismo día';
  return dias === 1 ? '1 día' : `${dias} días`;
}

function etiquetaDespues(dias) {
  return dias === 1 ? '1 día' : `${dias} días`;
}

function etiquetaCorta(dia, esAntes) {
  if (dia === NUNCA) return 'Nunca';
  if (esAntes && dia === 0) return 'Mismo día';
  return String(dia);
}

// Valor de la opción "Nunca": en el servidor equivale a una lista vacía.
const NUNCA = 'nunca';

// Línea de días de un tipo de aviso con un solo punto que se arrastra: se
// elige un único día. Tocar la línea lleva el punto a ese día; arrastrarlo lo
// mueve y se guarda una sola vez al soltar. Con teclado: flechas, Inicio y Fin.
// Para dejar de recibir correos se usa la campana.
function SelectorPeriodo({ titulo, ayuda, opciones: diasPermitidos, seleccionados, etiqueta: etiquetaDia, esAntes = false, conNunca = false, deshabilitado, onCambiar }) {
  // Con "Nunca", esa opción va al inicio de la línea y equivale a no enviar
  // este tipo de aviso (lista vacía).
  const opciones = conNunca ? [NUNCA, ...diasPermitidos] : diasPermitidos;
  const etiqueta = (dia) => (dia === NUNCA ? 'Nunca' : etiquetaDia(dia));
  const pistaRef = useRef(null);
  const arrastreRef = useRef(null);
  const [borrador, setBorrador] = useState(null);
  // Si quedaron varios días guardados de la versión anterior, se muestra el
  // menor; al mover el punto se guarda solo uno.
  const guardado = seleccionados.length ? Math.min(...seleccionados) : (conNunca ? NUNCA : null);
  const valor = borrador ?? guardado;
  const indiceValor = opciones.indexOf(valor);

  // Tras soltar se muestra el día nuevo al instante; cuando el servidor
  // responde se vuelve a mostrar lo que hay realmente guardado.
  useEffect(() => {
    if (!arrastreRef.current && !deshabilitado) setBorrador(null);
  }, [seleccionados, deshabilitado]);

  const indiceEnPosicion = (clientX) => {
    const caja = pistaRef.current?.getBoundingClientRect();
    if (!caja || opciones.length < 2) return 0;
    const proporcion = Math.min(1, Math.max(0, (clientX - caja.left) / caja.width));
    return Math.round(proporcion * (opciones.length - 1));
  };

  const confirmar = (dia) => {
    const lista = dia === NUNCA ? [] : [dia];
    const cambio = seleccionados.length !== lista.length || seleccionados[0] !== lista[0];
    setBorrador(cambio ? dia : null);
    if (cambio) onCambiar(lista);
  };

  const alPresionar = (evento) => {
    if (deshabilitado) return;
    evento.preventDefault();
    const dia = opciones[indiceEnPosicion(evento.clientX)];
    arrastreRef.current = { dia };
    pistaRef.current?.setPointerCapture?.(evento.pointerId);
    pistaRef.current?.focus({ preventScroll: true });
    setBorrador(dia);
  };

  const alMover = (evento) => {
    const arrastre = arrastreRef.current;
    if (!arrastre) return;
    const dia = opciones[indiceEnPosicion(evento.clientX)];
    if (dia === arrastre.dia) return;
    arrastre.dia = dia;
    setBorrador(dia);
  };

  const alSoltar = () => {
    const arrastre = arrastreRef.current;
    if (!arrastre) return;
    arrastreRef.current = null;
    confirmar(arrastre.dia);
  };

  const alTeclear = (evento) => {
    if (deshabilitado) return;
    const actual = indiceValor < 0 ? 0 : indiceValor;
    const destinos = {
      ArrowLeft: actual - 1, ArrowDown: actual - 1,
      ArrowRight: actual + 1, ArrowUp: actual + 1,
      Home: 0, End: opciones.length - 1,
    };
    if (!(evento.key in destinos)) return;
    evento.preventDefault();
    const indice = Math.min(opciones.length - 1, Math.max(0, destinos[evento.key]));
    confirmar(opciones[indice]);
  };

  const posicionDe = (indice) => (opciones.length > 1 ? (indice / (opciones.length - 1)) * 100 : 50);

  return (
    <div className={`recordatorios-periodo${deshabilitado ? ' recordatorios-periodo--deshabilitado' : ''}`}>
      <div className="recordatorios-periodo__cabecera">
        <span className="recordatorios-periodo__titulo">{titulo}</span>
        <span className="recordatorios-periodo__resumen">{valor === null ? 'Sin elegir' : etiqueta(valor)}</span>
      </div>
      <div
        ref={pistaRef}
        className={`recordatorios-linea${borrador !== null && arrastreRef.current ? ' recordatorios-linea--arrastrando' : ''}`}
        role="slider"
        tabIndex={deshabilitado ? -1 : 0}
        aria-label={titulo}
        aria-valuemin={0}
        aria-valuemax={opciones.length - 1}
        aria-valuenow={indiceValor < 0 ? 0 : indiceValor}
        aria-valuetext={valor === null ? 'Sin elegir' : etiqueta(valor)}
        aria-disabled={deshabilitado || undefined}
        onPointerDown={alPresionar}
        onPointerMove={alMover}
        onPointerUp={alSoltar}
        onPointerCancel={alSoltar}
        onKeyDown={alTeclear}
      >
        <span className="recordatorios-linea__pista" aria-hidden="true" />
        {opciones.map((dia, indice) => (
          <span
            key={dia}
            className={`recordatorios-punto${dia === valor ? ' recordatorios-punto--marcado' : ''}`}
            style={{ left: `${posicionDe(indice)}%` }}
            aria-hidden="true"
          >
            <span className="recordatorios-punto__marca" />
            <span className="recordatorios-punto__etiqueta">{etiquetaCorta(dia, esAntes)}</span>
          </span>
        ))}
        {indiceValor >= 0 && (
          <span
            className="recordatorios-linea__tirador"
            style={{ left: `${posicionDe(indiceValor)}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      {ayuda && <small className="recordatorios-periodo__ayuda">{ayuda}</small>}
    </div>
  );
}

// Panel de destinatarios de los recordatorios de pago de Starlink.
// El Administrador ve a todas las personas con acceso al módulo y elige quién
// recibe los correos; las demás personas solo ven y ajustan su propia fila.
export default function RecordatoriosStarlink({ token, onCerrar }) {
  const [datos, setDatos] = useState(null);
  const [guardandoUid, setGuardandoUid] = useState(null);
  const [enviandoUid, setEnviandoUid] = useState(null);
  const { notificarError, notificarExito } = useNotification();

  const cargar = async () => {
    try {
      const respuesta = await apiJson('/api/admin/starlink/recordatorios/destinatarios', {
        headers: { Authorization: `Bearer ${token}` },
      });
      setDatos(respuesta);
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudieron cargar los recordatorios' });
      onCerrar();
    }
  };

  useEffect(() => { cargar(); }, []);

  const guardar = async (destinatario, cambios) => {
    setGuardandoUid(destinatario.uid);
    try {
      const respuesta = await apiJson(`/api/admin/starlink/recordatorios/destinatarios/${destinatario.uid}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(cambios),
      });
      setDatos((actual) => ({
        ...actual,
        destinatarios: actual.destinatarios.map((item) => (
          item.uid === destinatario.uid ? respuesta.destinatario : item
        )),
      }));
      notificarExito('Preferencias de recordatorio guardadas.', { titulo: 'Recordatorios actualizados' });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo guardar' });
    } finally {
      setGuardandoUid(null);
    }
  };

  const enviarAhora = async (destinatario) => {
    setEnviandoUid(destinatario.uid);
    try {
      const respuesta = await apiJson(`/api/admin/starlink/recordatorios/destinatarios/${destinatario.uid}/enviar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (respuesta.enviado) {
        notificarExito(`Se envió a ${respuesta.email} un aviso con ${respuesta.cantidad} pago(s) pendiente(s).`, {
          titulo: 'Correo enviado',
        });
      } else {
        notificarExito('No hay pagos pendientes en los próximos 15 días ni vencidos sin pagar, así que no se envió el correo.', {
          titulo: 'Nada que enviar',
        });
      }
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo enviar el correo' });
    } finally {
      setEnviandoUid(null);
    }
  };

  return (
    <div
      className="modal-overlay modal-monitoreo-pozo-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Recordatorios por correo"
      onClick={(event) => { if (event.target === event.currentTarget) onCerrar(); }}
    >
      <div className="modal-monitoreo-pozo">
        <header className="modal-monitoreo-pozo-header">
          <div>
            <span className="dashboard-eyebrow">Recordatorios por correo</span>
            <h2 style={{ margin: '4px 0 0', color: '#fff', fontSize: 20 }}>Avisos de pago de Starlink</h2>
          </div>
          <button type="button" className="modal-monitoreo-pozo-close" onClick={onCerrar} aria-label="Cerrar modal">
            <FiX aria-hidden="true" />
          </button>
        </header>

        <div className="modal-monitoreo-pozo-body">
          <p className="modal-monitoreo-pozo-intro">
            {datos?.esAdministrador
              ? 'Estas son las personas con acceso al módulo Starlink. Elige quién recibe los correos y cuándo: antes del vencimiento y, si el pago sigue pendiente, después. Al dar acceso al módulo a un rol, sus usuarios aparecen aquí automáticamente. Con "Enviar ahora" mandas en el momento un correo con los pagos pendientes.'
              : 'Elige si quieres recibir los correos y cuándo: antes del vencimiento y, si el pago sigue pendiente, después. Arrastra el punto hasta el día que prefieras; para no recibir ningún correo, usa la campana.'}
          </p>

          {!datos ? (
            <p className="recordatorios-vacio"><FiRefreshCw className="starlink-spin" /> Cargando…</p>
          ) : datos.destinatarios.length === 0 ? (
            <p className="recordatorios-vacio">No hay usuarios activos con acceso al módulo Starlink.</p>
          ) : (
            <ul className="recordatorios-lista">
              {datos.destinatarios.map((destinatario) => {
                const guardando = guardandoUid === destinatario.uid;
                return (
                  <li
                    key={destinatario.uid}
                    className={`recordatorios-item ${destinatario.activo ? '' : 'recordatorios-item--inactivo'}`}
                  >
                    <div className="recordatorios-item__cabecera">
                      <div className="recordatorios-item__persona">
                        <strong>
                          {destinatario.nombre || destinatario.email}
                          {destinatario.uid === datos.uidActual && <span className="recordatorios-tu"> (tú)</span>}
                        </strong>
                        <small>{destinatario.email} · {destinatario.rol || 'Sin rol'}</small>
                      </div>
                      <div className="recordatorios-item__acciones">
                      <button
                        type="button"
                        className="recordatorios-enviar"
                        onClick={() => enviarAhora(destinatario)}
                        disabled={enviandoUid === destinatario.uid}
                        title={`Enviar ahora un correo con los pagos pendientes a ${destinatario.email}`}
                      >
                        {enviandoUid === destinatario.uid
                          ? <FiRefreshCw className="starlink-spin" aria-hidden="true" />
                          : <FiSend aria-hidden="true" />}
                        {enviandoUid === destinatario.uid ? 'Enviando…' : 'Enviar ahora'}
                      </button>
                      <button
                        type="button"
                        className={`recordatorios-switch ${destinatario.activo ? 'recordatorios-switch--on' : ''}`}
                        onClick={() => guardar(destinatario, { activo: !destinatario.activo })}
                        disabled={guardando}
                        role="switch"
                        aria-checked={destinatario.activo}
                        title={destinatario.activo ? 'Dejar de enviar correos' : 'Enviar correos'}
                      >
                        <span className="recordatorios-switch__pista" aria-hidden="true">
                          <span className="recordatorios-switch__perilla" />
                        </span>
                        {destinatario.activo ? 'Recibe correos' : 'Sin correos'}
                      </button>
                      </div>
                    </div>

                    <SelectorPeriodo
                      titulo="Antes del vencimiento"
                      opciones={datos.diasPermitidos}
                      seleccionados={destinatario.diasAnticipacion}
                      etiqueta={etiquetaAntes}
                      esAntes
                      deshabilitado={guardando || !destinatario.activo}
                      onCambiar={(dias) => guardar(destinatario, { diasAnticipacion: dias })}
                    />
                    <SelectorPeriodo
                      titulo="Después del vencimiento"
                      ayuda="Solo se envía si el pago todavía no está registrado como pagado. Elige «Nunca» para no recibir avisos después del vencimiento."
                      conNunca
                      opciones={datos.diasDespuesPermitidos}
                      seleccionados={destinatario.diasDespues}
                      etiqueta={etiquetaDespues}
                      deshabilitado={guardando || !destinatario.activo}
                      onCambiar={(dias) => guardar(destinatario, { diasDespues: dias })}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
