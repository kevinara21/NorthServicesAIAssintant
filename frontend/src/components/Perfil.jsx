import { useRef, useState } from 'react';
import { FiCamera, FiCheck, FiCheckCircle, FiEye, FiEyeOff, FiKey, FiLock, FiSave, FiSend, FiTrash2 } from 'react-icons/fi';
import { EmailAuthProvider, reauthenticateWithCredential } from 'firebase/auth';
import { auth } from '../services/firebaseConfig';
import { apiJson } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import useCountdown, { formatearSegundos } from '../hooks/useCountdown';

const OTP_DIARIO = 5;
const LADO_FOTO_PERFIL = 400;
const CALIDAD_FOTO_PERFIL = 0.9;
const TAMANO_MAXIMO_ORIGINAL = 15 * 1024 * 1024;

function cargarImagen(archivo) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(archivo);
    const imagen = new Image();
    imagen.onload = () => {
      URL.revokeObjectURL(url);
      resolve(imagen);
    };
    imagen.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo leer la imagen. Prueba con un archivo JPG o PNG.'));
    };
    imagen.src = url;
  });
}

// Comprime la foto sin que se note: se recorta al centro en un cuadrado y se
// reduce a 400x400 por pasos de la mitad (reducir de golpe una foto de 4000 px
// la deja pixelada). Se guarda en WebP con calidad 0.9, que pesa mucho menos
// que JPEG a la misma calidad; si el navegador no sabe generar WebP, JPEG.
// Una foto de cámara de 3-8 MB queda en unos 20-50 KB, nítida en el avatar.
async function prepararFotoPerfil(archivo) {
  const imagen = await cargarImagen(archivo);
  const lado = Math.min(imagen.naturalWidth, imagen.naturalHeight);
  let lienzo = document.createElement('canvas');
  lienzo.width = lado;
  lienzo.height = lado;
  let contexto = lienzo.getContext('2d');
  contexto.drawImage(
    imagen,
    (imagen.naturalWidth - lado) / 2,
    (imagen.naturalHeight - lado) / 2,
    lado,
    lado,
    0,
    0,
    lado,
    lado
  );

  let actual = lado;
  while (actual > LADO_FOTO_PERFIL) {
    const siguiente = Math.max(LADO_FOTO_PERFIL, Math.round(actual / 2));
    const reducido = document.createElement('canvas');
    reducido.width = siguiente;
    reducido.height = siguiente;
    const contextoReducido = reducido.getContext('2d');
    contextoReducido.imageSmoothingEnabled = true;
    contextoReducido.imageSmoothingQuality = 'high';
    contextoReducido.drawImage(lienzo, 0, 0, siguiente, siguiente);
    lienzo = reducido;
    contexto = contextoReducido;
    actual = siguiente;
  }

  // Fondo blanco para PNG con transparencia (JPEG no la admite).
  const final = document.createElement('canvas');
  final.width = actual;
  final.height = actual;
  const contextoFinal = final.getContext('2d');
  contextoFinal.fillStyle = '#ffffff';
  contextoFinal.fillRect(0, 0, actual, actual);
  contextoFinal.drawImage(lienzo, 0, 0);

  const webp = final.toDataURL('image/webp', CALIDAD_FOTO_PERFIL);
  return webp.startsWith('data:image/webp')
    ? webp
    : final.toDataURL('image/jpeg', CALIDAD_FOTO_PERFIL);
}

export default function Perfil({ usuario, token, onUsuarioActualizado, fotoPerfilUrl = '' }) {
  const [nombre, setNombre] = useState(usuario?.nombre || '');
  const [apellido, setApellido] = useState(usuario?.apellido || '');
  const [telefono, setTelefono] = useState(usuario?.whatsapp || '');
  const [codigo, setCodigo] = useState('');
  const [canal, setCanal] = useState('sms');
  const [cargando, setCargando] = useState(false);
  const [otpEnviado, setOtpEnviado] = useState(false);
  const [restanteHoy, setRestanteHoy] = useState(null);
  const [passwordActual, setPasswordActual] = useState('');
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [repetirPassword, setRepetirPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState({ actual: false, nueva: false, repetir: false });
  const { notificarExito, notificarError } = useNotification();
  const [guardandoFoto, setGuardandoFoto] = useState(false);
  const inputFotoRef = useRef(null);

  const { restante: espera, iniciar: iniciarEspera } = useCountdown(
    `otp:verificar-whatsapp:${usuario?.uid || 'anonimo'}`
  );

  const llamada = async (ruta, opciones = {}) => apiJson(ruta, {
    ...opciones,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...opciones.headers },
  });

  const guardarPerfil = async (event) => {
    if (event) event.preventDefault();
    setCargando(true);
    try {
      const data = await llamada('/api/perfil', { method: 'PUT', body: JSON.stringify({ nombre, apellido }) });
      onUsuarioActualizado(data.usuario);
      notificarExito('Perfil actualizado correctamente. El correo corporativo también fue actualizado.', {
        titulo: 'Perfil actualizado',
        duracion: 5000,
      });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo actualizar el perfil', duracion: 5500 });
    } finally { setCargando(false); }
  };

  const cambiarFoto = async (event) => {
    const archivo = event.target.files?.[0];
    event.target.value = '';
    if (!archivo) return;
    if (!/^image\/(jpeg|png|webp|gif|bmp)$/i.test(archivo.type)) {
      notificarError('Elige una imagen JPG, PNG o WebP.', { titulo: 'Formato no válido', duracion: 5000 });
      return;
    }
    if (archivo.size > TAMANO_MAXIMO_ORIGINAL) {
      notificarError('La imagen supera los 15 MB. Elige una más liviana.', { titulo: 'Imagen muy grande', duracion: 5000 });
      return;
    }
    setGuardandoFoto(true);
    try {
      const foto = await prepararFotoPerfil(archivo);
      const data = await llamada('/api/perfil/foto', { method: 'PUT', body: JSON.stringify({ foto }) });
      onUsuarioActualizado({ ...usuario, fotoPerfilVersion: data.usuario?.fotoPerfilVersion || Date.now() });
      notificarExito('Tu foto de perfil se actualizó.', { titulo: 'Foto actualizada', duracion: 4000 });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo guardar la foto', duracion: 5500 });
    } finally { setGuardandoFoto(false); }
  };

  const quitarFoto = async () => {
    setGuardandoFoto(true);
    try {
      await llamada('/api/perfil/foto', { method: 'DELETE' });
      onUsuarioActualizado({ ...usuario, fotoPerfilVersion: 0 });
      notificarExito('Se quitó tu foto de perfil.', { titulo: 'Foto eliminada', duracion: 4000 });
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo quitar la foto', duracion: 5500 });
    } finally { setGuardandoFoto(false); }
  };

  const enviarCodigo = async () => {
    if (espera > 0) return;
    setCargando(true);
    try {
      const data = await llamada('/api/otp/solicitar', { method: 'POST', body: JSON.stringify({ telefono, canal }) });
      setOtpEnviado(true);
      iniciarEspera(data.reintentarEn || 120);
      if (typeof data.restanteHoy === 'number') setRestanteHoy(data.restanteHoy);
      notificarExito(`Código enviado correctamente por ${canal === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`, {
        titulo: 'Código enviado',
        duracion: 5000,
      });
    } catch (error) {
      if (error.reintentarEn) iniciarEspera(error.reintentarEn);
      if (typeof error.restanteHoy === 'number') setRestanteHoy(error.restanteHoy);
      notificarError(error.message, { titulo: 'No se pudo enviar el código', duracion: 5500 });
    } finally { setCargando(false); }
  };

  const verificarCodigo = async (event) => {
    if (event) event.preventDefault();
    setCargando(true);
    try {
      await llamada('/api/otp/verificar', { method: 'POST', body: JSON.stringify({ telefono, codigo }) });
      onUsuarioActualizado({ ...usuario, whatsapp: telefono, whatsappVerificado: true });
      notificarExito(`Número verificado correctamente mediante ${canal === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`, {
        titulo: 'Número verificado',
        duracion: 5000,
      });
      setOtpEnviado(false);
      setCodigo('');
    } catch (error) {
      notificarError(error.message, { titulo: 'No se pudo verificar el código', duracion: 5500 });
    } finally { setCargando(false); }
  };

  const cambiarPassword = async () => {
    setCargando(true);
    try {
      if (nuevaPassword.length < 6) throw new Error('La nueva contraseña debe tener al menos 6 caracteres.');
      if (nuevaPassword !== repetirPassword) throw new Error('Las nuevas contraseñas no coinciden.');
      const usuarioActual = auth.currentUser;
      if (!usuarioActual) throw new Error('La sesión de Firebase ha expirado. Inicia sesión nuevamente.');
      const credenciales = EmailAuthProvider.credential(usuarioActual.email, passwordActual);
      await reauthenticateWithCredential(usuarioActual, credenciales);
      await llamada('/api/password/cambiar', { method: 'PUT', body: JSON.stringify({ nuevaPassword }) });
      setPasswordActual('');
      setNuevaPassword('');
      setRepetirPassword('');
      notificarExito('La contraseña se actualizó correctamente.', {
        titulo: 'Contraseña actualizada',
        duracion: 5000,
      });
    } catch (error) {
      const mensajeError = error.code === 'auth/invalid-credential' || error.code === 'auth/wrong-password'
        ? 'La contraseña actual ingresada es incorrecta.'
        : error.message;
      notificarError(mensajeError, { titulo: 'Contraseña incorrecta', duracion: 5500 });
    } finally { setCargando(false); }
  };

  return (
    <section className="profile-layout">
      <div className="profile-heading">
        <h1>Mi perfil</h1>
        <p>Administra tus datos de acceso y verifica el número asociado a tu cuenta.</p>
      </div>
      <div className="profile-panel profile-panel-unified">
        <div className="profile-foto">
          <div className="profile-foto__avatar" aria-hidden="true">
            {fotoPerfilUrl
              ? <img src={fotoPerfilUrl} alt="" />
              : <span>{(usuario?.nombre || 'U').charAt(0).toUpperCase()}</span>}
          </div>
          <div className="profile-foto__info">
            <strong>Foto de perfil</strong>
            <small>Se muestra en la esquina superior junto a tu correo. JPG, PNG o WebP.</small>
            <div className="profile-foto__acciones">
              <input
                ref={inputFotoRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={cambiarFoto}
                hidden
              />
              <button
                type="button"
                className="profile-foto__boton"
                onClick={() => inputFotoRef.current?.click()}
                disabled={guardandoFoto}
              >
                <FiCamera aria-hidden="true" /> {guardandoFoto ? 'Guardando…' : usuario?.fotoPerfilVersion ? 'Cambiar foto' : 'Subir foto'}
              </button>
              {Boolean(usuario?.fotoPerfilVersion) && (
                <button
                  type="button"
                  className="profile-foto__boton profile-foto__boton--quitar"
                  onClick={quitarFoto}
                  disabled={guardandoFoto}
                >
                  <FiTrash2 aria-hidden="true" /> Quitar
                </button>
              )}
            </div>
          </div>
          {/* Guarda los datos personales del formulario de abajo. */}
          <button
            className="profile-primary-button profile-foto__guardar"
            type="submit"
            form="perfil-datos-form"
            disabled={cargando}
          >
            <FiSave aria-hidden="true" /> Guardar cambios
          </button>
        </div>
        <h3>Datos personales</h3>
        <form id="perfil-datos-form" onSubmit={guardarPerfil}>
          <div className="profile-personal-grid">
            {/* Fila 1: Nombre, Apellido, Canal de código OTP */}
            <label>
              Nombre
              <input value={nombre} onChange={(event) => setNombre(event.target.value)} required />
            </label>
            <label>
              Apellido
              <input value={apellido} onChange={(event) => setApellido(event.target.value)} required />
            </label>
            <label>
              Canal de código OTP
              <select className="profile-channel-select" value={canal} onChange={(event) => { setCanal(event.target.value); setOtpEnviado(false); }}>
                <option value="sms">SMS</option>
                <option value="whatsapp">WhatsApp</option>
              </select>
            </label>

            {/* Fila 2: Correo corporativo, Número de teléfono, Enviar código */}
            <label>
              Correo corporativo
              <input value={`${nombre.toLowerCase()}.${apellido.toLowerCase()}@northservices.com.pe`} readOnly />
            </label>
            <label>
              Número de teléfono
              <input value={telefono} onChange={(event) => setTelefono(event.target.value)} placeholder="+51987654321" required />
            </label>
            <div className="profile-action-wrapper">
              <button
                className="profile-primary-button profile-btn-full"
                type="button"
                onClick={enviarCodigo}
                disabled={cargando || espera > 0}
              >
                <FiSend /> {espera > 0
                  ? `Reenviar en ${formatearSegundos(espera)}`
                  : otpEnviado ? 'Reenviar código' : 'Enviar código'}
              </button>
              {typeof restanteHoy === 'number' && (
                <small className="profile-otp-hint">
                  Códigos restantes hoy: {restanteHoy} de {OTP_DIARIO}.
                </small>
              )}
            </div>

            {/* Fila 3: Código OTP y Verificar, o el aviso de número verificado.
                Solo se pintan cuando hay algo que mostrar, para no dejar una
                fila vacía (Guardar cambios está junto a la foto). */}
            {otpEnviado ? (
              <>
                <label>
                  Código OTP
                  <input value={codigo} onChange={(event) => setCodigo(event.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" maxLength="6" placeholder="Ingresa 6 dígitos" required />
                </label>
                <div className="profile-action-wrapper">
                  <button className="profile-primary-button profile-btn-full" type="button" onClick={verificarCodigo} disabled={cargando}>
                    <FiCheck /> Verificar número
                  </button>
                </div>
              </>
            ) : (
              usuario?.whatsappVerificado && telefono === usuario.whatsapp && (
                <div className="profile-verified-badge"><FiCheckCircle /> Número verificado</div>
              )
            )}
          </div>
        </form>

        <div className="profile-password-section">
          <h3><FiLock /> Cambiar contraseña</h3>
          <div className="profile-password-fields">
            <label>
              Contraseña actual
              <span className="password-field">
                <input type={passwordVisible.actual ? 'text' : 'password'} value={passwordActual} onChange={(event) => setPasswordActual(event.target.value)} required />
                <button type="button" className="password-toggle" onClick={() => setPasswordVisible((visible) => ({ ...visible, actual: !visible.actual }))} aria-label={passwordVisible.actual ? 'Ocultar contraseña' : 'Mostrar contraseña'}>
                  {passwordVisible.actual ? <FiEyeOff /> : <FiEye />}
                </button>
              </span>
            </label>
            <label>
              Nueva contraseña
              <span className="password-field">
                <input type={passwordVisible.nueva ? 'text' : 'password'} value={nuevaPassword} onChange={(event) => setNuevaPassword(event.target.value)} minLength="6" required />
                <button type="button" className="password-toggle" onClick={() => setPasswordVisible((visible) => ({ ...visible, nueva: !visible.nueva }))} aria-label={passwordVisible.nueva ? 'Ocultar contraseña' : 'Mostrar contraseña'}>
                  {passwordVisible.nueva ? <FiEyeOff /> : <FiEye />}
                </button>
              </span>
            </label>
            <div className="profile-password-repeat-wrap">
              <label>
                Repite la nueva contraseña
                <span className="password-field">
                  <input type={passwordVisible.repetir ? 'text' : 'password'} value={repetirPassword} onChange={(event) => setRepetirPassword(event.target.value)} minLength="6" required />
                  <button type="button" className="password-toggle" onClick={() => setPasswordVisible((visible) => ({ ...visible, repetir: !visible.repetir }))} aria-label={passwordVisible.repetir ? 'Ocultar contraseña' : 'Mostrar contraseña'}>
                    {passwordVisible.repetir ? <FiEyeOff /> : <FiEye />}
                  </button>
                </span>
              </label>
              <button
                className="profile-primary-button profile-password-icon-btn"
                type="button"
                onClick={cambiarPassword}
                disabled={cargando}
                title="Actualizar contraseña"
                aria-label="Actualizar contraseña"
              >
                <FiKey aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
