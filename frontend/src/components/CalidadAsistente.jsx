import { useEffect, useState } from 'react';
import { FiArrowDownRight, FiArrowUpRight, FiChevronRight, FiMinus, FiThumbsDown, FiThumbsUp } from 'react-icons/fi';
import { apiFetch } from '../services/api';

// Tarjeta del menú principal con la calidad de las respuestas del asistente:
// % de respuestas marcadas como útiles en los últimos 30 días y su tendencia
// frente a los 30 días anteriores. Los datos son totales anónimos.

const RADIO = 30;
const CIRCUNFERENCIA = 2 * Math.PI * RADIO;

function Tendencia({ actual, anterior }) {
  if (actual === null || anterior === null) return null;
  const diferencia = actual - anterior;
  if (diferencia === 0) {
    return <span className="calidad-asistente__tendencia"><FiMinus aria-hidden="true" /> Igual que los 30 días anteriores</span>;
  }
  const sube = diferencia > 0;
  return (
    <span className={`calidad-asistente__tendencia calidad-asistente__tendencia--${sube ? 'sube' : 'baja'}`}>
      {sube ? <FiArrowUpRight aria-hidden="true" /> : <FiArrowDownRight aria-hidden="true" />}
      {sube ? '+' : ''}{diferencia} pts frente a los 30 días anteriores
    </span>
  );
}

export default function CalidadAsistente({ token, onVerDetalle }) {
  const [datos, setDatos] = useState(null);

  useEffect(() => {
    if (!token) return undefined;
    let vigente = true;
    apiFetch('/api/asistente/calidad', { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.json())
      .then((respuesta) => { if (vigente && respuesta?.ok) setDatos(respuesta); })
      .catch(() => {});
    return () => { vigente = false; };
  }, [token]);

  if (!datos) return null;

  const { actual, anterior } = datos;
  const porcentaje = actual.porcentaje;
  const contenido = (
    <>
      <svg className="calidad-asistente__anillo" viewBox="0 0 72 72" aria-hidden="true">
        <circle cx="36" cy="36" r={RADIO} className="calidad-asistente__pista" />
        {porcentaje !== null && (
          <circle
            cx="36"
            cy="36"
            r={RADIO}
            className="calidad-asistente__progreso"
            strokeDasharray={`${(porcentaje / 100) * CIRCUNFERENCIA} ${CIRCUNFERENCIA}`}
            transform="rotate(-90 36 36)"
          />
        )}
        <text x="36" y="40" textAnchor="middle">{porcentaje === null ? '—' : `${porcentaje}%`}</text>
      </svg>
      <span className="calidad-asistente__texto">
        <strong>Calidad de las respuestas del asistente</strong>
        {actual.total ? (
          <>
            <small>
              {porcentaje}% de respuestas útiles en los últimos 30 días ({actual.total} {actual.total === 1 ? 'valoración' : 'valoraciones'})
            </small>
            <span className="calidad-asistente__votos">
              <span className="calidad-asistente__voto--util"><FiThumbsUp aria-hidden="true" /> {actual.likes} útiles</span>
              <span className="calidad-asistente__voto--no-util"><FiThumbsDown aria-hidden="true" /> {actual.dislikes} no útiles</span>
            </span>
            <Tendencia actual={porcentaje} anterior={anterior.porcentaje} />
          </>
        ) : (
          <small>Aún no hay valoraciones en los últimos 30 días. Aparecerán cuando el personal marque las respuestas del asistente como útiles o no útiles.</small>
        )}
      </span>
    </>
  );

  // El Administrador puede ir directo al detalle en Auditoría.
  if (onVerDetalle) {
    return (
      <button type="button" className="calidad-asistente calidad-asistente--enlace" onClick={onVerDetalle} title="Ver el detalle en Auditoría">
        {contenido}
        <FiChevronRight aria-hidden="true" className="calidad-asistente__flecha" />
      </button>
    );
  }
  return <div className="calidad-asistente">{contenido}</div>;
}
