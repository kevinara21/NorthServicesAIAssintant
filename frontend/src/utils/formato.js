// Formatos compartidos por varias pantallas.

// Fecha corta ("05 dic. 2026") desde un Timestamp de Firestore, su forma
// serializada ({ _seconds }) o cualquier valor que acepte Date.
export function formatearFecha(valor) {
  if (!valor) return 'Sin fecha';
  const fecha = valor?.toDate ? valor.toDate() : new Date(valor?._seconds ? valor._seconds * 1000 : valor);
  if (Number.isNaN(fecha.getTime())) return 'Sin fecha';
  return fecha.toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' });
}
