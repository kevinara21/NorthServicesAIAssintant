import React from 'react';

// Cargador con un balancín petrolero (pumpjack) dibujado en SVG.
// Todas las piezas comparten un mismo ciclo y van sincronizadas como en un
// equipo real: la manivela gira, la biela baja la cola de la viga, la viga
// pivota sobre el poste, la cabeza sube y baja la varilla dentro del pozo y,
// en cada carrera, cae una gota de petróleo por la tubería de salida.
export default function OilLoader({ label = 'Cargando', inline = false }) {
  return (
    <div className={`oil-loader${inline ? ' inline' : ''}`} role="status" aria-live="polite">
      <svg className="pumpjack" viewBox="0 0 220 130" aria-hidden="true" focusable="false">
        {/* Suelo y base */}
        <rect className="pj-suelo" x="6" y="123" width="208" height="3" rx="1.5" />
        <rect className="pj-base" x="56" y="117" width="140" height="6" rx="2" />

        {/* Varilla pulida: cuelga de la cabeza y entra al pozo */}
        <rect className="pj-varilla" x="27.5" y="66" width="3" height="50" rx="1.5" />

        {/* Pozo: cabezal y tubería de salida (tapa el extremo de la varilla) */}
        <rect className="pj-pozo" x="22" y="98" width="14" height="32" rx="2" />
        <rect className="pj-pozo" x="8" y="106" width="16" height="5" rx="1.5" />
        <ellipse className="pj-charco" cx="12" cy="123.5" rx="7" ry="1.6" />
        <circle className="pj-gota" cx="11" cy="113" r="2.6" />

        {/* Poste en A (Samson post) */}
        <path className="pj-poste" d="M94 117 L110 52 L126 117 M100 94 H120" />

        {/* Biela: une la cola de la viga con la manivela */}
        <rect className="pj-biela" x="162" y="50" width="4" height="52" rx="2" />

        {/* Manivela con contrapeso */}
        <g className="pj-manivela">
          <path className="pj-contrapeso" d="M164 100 A16 16 0 0 0 196 100 Z" />
          <rect className="pj-brazo" x="176.5" y="86" width="3" height="16" rx="1.5" />
          <circle className="pj-eje" cx="178" cy="100" r="4" />
        </g>

        {/* Viga oscilante con cabeza de caballo; pivota en (110, 50) */}
        <g className="pj-viga">
          <rect x="38" y="46" width="128" height="8" rx="3" />
          <path d="M44 41 H35 Q22 43 22 57 V68 H35 V57 Q35 51 44 51 Z" />
        </g>
        <circle className="pj-pivote" cx="110" cy="50" r="4.5" />
      </svg>
      <p className="oil-loader-label">
        {label}
        <span className="oil-loader-puntos" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span>
      </p>
    </div>
  );
}
