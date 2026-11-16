import { useEffect, useState } from 'react';
import { FiMoon, FiSun } from 'react-icons/fi';
import {
  alternarTema,
  obtenerTemaActual,
  suscribirTema,
  TEMA_OSCURO,
} from '../../theme';

export default function ThemeToggle({ className = '' }) {
  const [tema, setTema] = useState(obtenerTemaActual);

  useEffect(() => suscribirTema(setTema), []);

  const oscuro = tema === TEMA_OSCURO;
  const etiqueta = oscuro ? 'Activar modo claro' : 'Activar modo oscuro';

  return (
    <button
      type="button"
      className={`theme-toggle ${className}`.trim()}
      onClick={alternarTema}
      aria-label={etiqueta}
      aria-pressed={oscuro}
      title={etiqueta}
    >
      {oscuro ? <FiSun aria-hidden="true" /> : <FiMoon aria-hidden="true" />}
      <span className="theme-toggle-label">{oscuro ? 'Modo claro' : 'Modo oscuro'}</span>
    </button>
  );
}
