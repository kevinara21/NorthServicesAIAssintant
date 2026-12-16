import { useEffect, useState } from 'react';
import { DURACION_SESION_MS, formatearMinSeg } from '../../hooks/useSesionSegura';

// Reloj del botón "Cerrar sesión". Es el único componente que se redibuja
// cada segundo; el resto de la aplicación no se entera del tictac.
export default function ContadorSesion({ inicioSesion }) {
  const [ahora, setAhora] = useState(() => Date.now());

  useEffect(() => {
    const intervalo = setInterval(() => setAhora(Date.now()), 1000);
    return () => clearInterval(intervalo);
  }, []);

  const restante = inicioSesion
    ? Math.max(0, DURACION_SESION_MS - (ahora - inicioSesion))
    : DURACION_SESION_MS;
  return formatearMinSeg(restante);
}
