import { useEffect, useState } from 'react';
import { apiFetch } from '../services/api';

// Descarga la foto de perfil del usuario (GET /api/perfil/foto) con su token y
// la expone como URL local (blob:). Una etiqueta <img> no puede enviar el
// encabezado Authorization, por eso se pide con fetch. `version` cambia cada
// vez que se sube una foto nueva: con 0 no hay foto y no se pide nada.
export default function useFotoPerfil(token, version) {
  const [url, setUrl] = useState('');

  useEffect(() => {
    if (!token || !version) {
      setUrl('');
      return undefined;
    }
    let vigente = true;
    let creada = '';
    apiFetch(`/api/perfil/foto?v=${encodeURIComponent(version)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((respuesta) => (respuesta.ok ? respuesta.blob() : null))
      .then((blob) => {
        if (!vigente || !blob) return;
        creada = URL.createObjectURL(blob);
        setUrl(creada);
      })
      .catch(() => {});
    return () => {
      vigente = false;
      if (creada) URL.revokeObjectURL(creada);
    };
  }, [token, version]);

  return url;
}
