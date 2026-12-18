import { useEffect, useState } from 'react';
import { FiCalendar, FiChevronLeft, FiChevronRight, FiX } from 'react-icons/fi';
import { LuMegaphone } from 'react-icons/lu';
import { apiJson } from '../services/api';
import { Etiquetas, ImagenAnuncio, fechaCorta } from './Anuncios';
import '../styles/anuncios.css';

// Ventana que aparece al iniciar sesión cuando hay anuncios vigentes (los
// importantes primero). Sale una vez por inicio de sesión: al recargar la
// página dentro de la misma sesión ya no vuelve a aparecer.
const claveVisto = (uid) => `north_anuncios_inicio_${uid || 'anonimo'}`;

export default function AnunciosInicio({ token, uid, inicioSesion, onVerTodos }) {
  const [anuncios, setAnuncios] = useState([]);
  const [indice, setIndice] = useState(0);

  useEffect(() => {
    if (!token || !inicioSesion) return undefined;
    try {
      if (localStorage.getItem(claveVisto(uid)) === String(inicioSesion)) return undefined;
    } catch { /* sin almacenamiento: se muestra igual */ }
    let vigente = true;
    apiJson('/api/anuncios', { token, cache: 'no-store' })
      .then((datos) => {
        if (!vigente) return;
        const lista = (datos.anuncios || []).filter((a) => a.vigente);
        if (lista.length) setAnuncios(lista);
        else marcarVisto();
      })
      .catch(() => {});
    return () => { vigente = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, uid, inicioSesion]);

  function marcarVisto() {
    try { localStorage.setItem(claveVisto(uid), String(inicioSesion)); } catch { /* noop */ }
  }

  const cerrar = () => {
    marcarVisto();
    setAnuncios([]);
  };

  useEffect(() => {
    if (!anuncios.length) return undefined;
    const alPulsar = (e) => {
      if (e.key === 'Escape') cerrar();
      if (e.key === 'ArrowRight') setIndice((i) => Math.min(i + 1, anuncios.length - 1));
      if (e.key === 'ArrowLeft') setIndice((i) => Math.max(i - 1, 0));
    };
    document.addEventListener('keydown', alPulsar);
    return () => document.removeEventListener('keydown', alPulsar);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anuncios.length]);

  if (!anuncios.length) return null;
  const anuncio = anuncios[Math.min(indice, anuncios.length - 1)];
  const varios = anuncios.length > 1;

  return (
    <div className="anuncios__overlay anuncios__overlay--inicio" role="dialog" aria-modal="true" aria-label="Anuncios"
      onMouseDown={(e) => { if (e.target === e.currentTarget) cerrar(); }}>
      <article className="anuncios__detalle anuncios__inicio">
        <ImagenAnuncio key={anuncio.id} token={token} anuncio={anuncio} className="anuncios__detalle-imagen" alt={anuncio.titulo} />
        <div className="anuncios__detalle-texto">
          <div className="anuncios__detalle-cabecera">
            <span className="anuncios__inicio-titulo">
              <LuMegaphone aria-hidden="true" /> {varios ? `Anuncios (${indice + 1} de ${anuncios.length})` : 'Anuncio'}
            </span>
            <button type="button" className="anuncios__icono-boton" onClick={cerrar} aria-label="Cerrar"><FiX /></button>
          </div>
          <Etiquetas anuncio={anuncio} />
          <h2>{anuncio.titulo}</h2>
          {anuncio.resumen && <p>{anuncio.resumen}</p>}
          {anuncio.fechaEvento && (
            <ul className="anuncios__datos"><li><FiCalendar aria-hidden="true" /> Fecha: {fechaCorta(anuncio.fechaEvento)}</li></ul>
          )}

          {varios && (
            <div className="anuncios__inicio-navegacion">
              <button type="button" className="anuncios__icono-boton" onClick={() => setIndice((i) => i - 1)} disabled={indice === 0} aria-label="Anuncio anterior"><FiChevronLeft /></button>
              <div className="anuncios__inicio-puntos">
                {anuncios.map((a, i) => (
                  <button key={a.id} type="button" className={i === indice ? 'activo' : ''} onClick={() => setIndice(i)} aria-label={`Ver anuncio ${i + 1}`} aria-current={i === indice} />
                ))}
              </div>
              <button type="button" className="anuncios__icono-boton" onClick={() => setIndice((i) => i + 1)} disabled={indice === anuncios.length - 1} aria-label="Anuncio siguiente"><FiChevronRight /></button>
            </div>
          )}

          <div className="anuncios__detalle-acciones">
            <button type="button" className="anuncios__boton-secundario" onClick={() => { cerrar(); onVerTodos?.(); }}>Ver todos los anuncios</button>
            <button type="button" className="anuncios__boton-principal" onClick={cerrar}>Entendido</button>
          </div>
        </div>
      </article>
    </div>
  );
}
