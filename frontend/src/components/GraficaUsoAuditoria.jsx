import { useState } from 'react';

// Gráfica de columnas apiladas (consultas abajo, descargas arriba) para la
// serie de Auditoría. Cada periodo llega como { periodo, consultas, descargas }
// con la clave YYYY-MM-DDTHH (hora) o YYYY-MM-DD (día, semana o mes).

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

function partes(clave) {
  const [fecha, hora] = String(clave).split('T');
  const [anio, mes, dia] = fecha.split('-').map(Number);
  const utc = new Date(Date.UTC(anio, mes - 1, dia));
  return { anio, mes, dia, hora: hora !== undefined ? Number(hora) : null, diaSemana: utc.getUTCDay(), utc };
}

const dosDigitos = (n) => String(n).padStart(2, '0');

function etiquetaEje(clave, agrupar, multiplesDias) {
  const p = partes(clave);
  if (agrupar === 'hora') {
    return multiplesDias && p.hora === 0 ? `${p.dia} ${MESES[p.mes - 1]}` : `${dosDigitos(p.hora)}h`;
  }
  if (agrupar === 'mes') return `${MESES[p.mes - 1]} ${String(p.anio).slice(2)}`;
  return `${p.dia} ${MESES[p.mes - 1]}`;
}

function etiquetaDetalle(clave, agrupar) {
  const p = partes(clave);
  const fecha = `${DIAS[p.diaSemana]} ${p.dia} ${MESES[p.mes - 1]} ${p.anio}`;
  if (agrupar === 'hora') return `${fecha}, ${dosDigitos(p.hora)}:00 – ${dosDigitos((p.hora + 1) % 24)}:00`;
  if (agrupar === 'dia') return fecha;
  if (agrupar === 'semana') {
    const fin = new Date(p.utc);
    fin.setUTCDate(fin.getUTCDate() + 6);
    return `Semana del ${p.dia} ${MESES[p.mes - 1]} al ${fin.getUTCDate()} ${MESES[fin.getUTCMonth()]} ${fin.getUTCFullYear()}`;
  }
  return `${MESES[p.mes - 1]} ${p.anio}`;
}

// Máximo "redondo" del eje (1, 2, 5, 10, 20, 50…) para que las líneas guía
// caigan en números fáciles de leer.
function maximoRedondo(valor) {
  if (valor <= 4) return 4;
  const potencia = 10 ** Math.floor(Math.log10(valor));
  const paso = [1, 2, 5, 10].find((m) => m * potencia >= valor) * potencia;
  return paso;
}

export default function GraficaUsoAuditoria({ serie = [], agrupar = 'mes' }) {
  const [activo, setActivo] = useState(null);

  if (serie.length === 0) {
    return <p className="auditoria__vacio">Todavía no hay eventos en este rango.</p>;
  }

  const maximo = maximoRedondo(Math.max(...serie.map((p) => p.consultas + p.descargas)));
  const guias = [maximo, maximo / 2, 0];
  const multiplesDias = agrupar === 'hora' && new Set(serie.map((p) => p.periodo.slice(0, 10))).size > 1;
  const paso = Math.max(1, Math.ceil(serie.length / 12));
  const mostrarEtiqueta = (i) => (multiplesDias ? partes(serie[i].periodo).hora % 6 === 0 : i % paso === 0);
  const totalConsultas = serie.reduce((s, p) => s + p.consultas, 0);
  const totalDescargas = serie.reduce((s, p) => s + p.descargas, 0);
  const puntoActivo = activo !== null ? serie[activo] : null;

  return (
    <div className="grafica-uso">
      <div
        className="grafica-uso__cuerpo"
        role="img"
        aria-label={`${totalConsultas} consultas y ${totalDescargas} descargas en ${serie.length} periodos`}
        onMouseLeave={() => setActivo(null)}
      >
        <div className="grafica-uso__eje-y" aria-hidden="true">
          {guias.map((g) => <span key={g}>{Number.isInteger(g) ? g : g.toFixed(1)}</span>)}
        </div>
        <div className="grafica-uso__area">
          {guias.map((g) => (
            <span key={g} className="grafica-uso__guia" style={{ bottom: `${(g / maximo) * 100}%` }} />
          ))}
          <div className="grafica-uso__columnas">
            {serie.map((punto, i) => (
              <div
                key={punto.periodo}
                className={`grafica-uso__columna${activo === i ? ' activa' : ''}`}
                onMouseEnter={() => setActivo(i)}
                onFocus={() => setActivo(i)}
                onBlur={() => setActivo(null)}
                tabIndex={0}
                aria-label={`${etiquetaDetalle(punto.periodo, agrupar)}: ${punto.consultas} consultas, ${punto.descargas} descargas`}
              >
                <div className="grafica-uso__pila" style={{ height: `${((punto.consultas + punto.descargas) / maximo) * 100}%` }}>
                  {punto.descargas > 0 && <span className="grafica-uso__seg grafica-uso__seg--descargas" style={{ flexGrow: punto.descargas }} />}
                  {punto.consultas > 0 && <span className="grafica-uso__seg grafica-uso__seg--consultas" style={{ flexGrow: punto.consultas }} />}
                </div>
              </div>
            ))}
          </div>
          {puntoActivo && (
            <div
              className={`grafica-uso__tooltip${activo > serie.length / 2 ? ' izquierda' : ''}`}
              style={{ left: `${((activo + 0.5) / serie.length) * 100}%` }}
              role="status"
            >
              <strong>{etiquetaDetalle(puntoActivo.periodo, agrupar)}</strong>
              <span><i className="auditoria__punto auditoria__punto--consultas" /> Consultas <b>{puntoActivo.consultas}</b></span>
              <span><i className="auditoria__punto auditoria__punto--descargas" /> Descargas <b>{puntoActivo.descargas}</b></span>
            </div>
          )}
        </div>
      </div>
      <div className="grafica-uso__eje-x" aria-hidden="true">
        {serie.map((punto, i) => (
          <span key={punto.periodo}>{mostrarEtiqueta(i) ? etiquetaEje(punto.periodo, agrupar, multiplesDias) : ''}</span>
        ))}
      </div>
      <p className="auditoria__leyenda">
        <span><i className="auditoria__punto auditoria__punto--consultas" /> Consultas</span>
        <span><i className="auditoria__punto auditoria__punto--descargas" /> Descargas</span>
      </p>
    </div>
  );
}
