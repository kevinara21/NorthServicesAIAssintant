import { FiActivity, FiCompass, FiCpu, FiFolder, FiLayers, FiMail, FiMessageCircle, FiSearch, FiUser, FiWifi } from 'react-icons/fi';

const capacidades = [
  { icon: FiSearch, titulo: 'Información al instante', texto: 'Consulta información de la empresa de forma rápida y clara para resolver dudas del día a día.', color: 'blue' },
  { icon: FiFolder, titulo: 'Documentos en un solo lugar', texto: 'Encuentra manuales y recursos internos fácilmente, con el material del equipo siempre a la mano.', color: 'green' },
  { icon: FiActivity, titulo: 'Datos técnicos y operativos', texto: 'Revisa información organizada para comprender cada situación y tomar decisiones con confianza.', color: 'amber' },
  { icon: FiWifi, titulo: 'Gestión de Starlink', texto: 'Administra equipos Starlink y da seguimiento a pagos, estado y servicios desde un mismo espacio.', color: 'cyan' },
  { icon: FiLayers, titulo: 'Procesos más ordenados', texto: 'Centraliza actividades internas para una gestión más eficiente, clara y fácil de seguir.', color: 'violet' },
  { icon: FiCpu, titulo: 'Asistente inteligente', texto: 'Obtén apoyo con inteligencia artificial para resolver consultas, encontrar información y agilizar tareas del día a día.', color: 'red' },
];

function Burbuja({ icon: Icon, titulo, texto, color, lado }) {
  return (
    <div className={`info-bubble info-bubble--${color} info-bubble--${lado}`}>
      <span className="info-bubble__icon" aria-hidden="true"><Icon /></span>
      <div className="info-bubble__body">
        <strong>{titulo}</strong>
        <p>{texto}</p>
      </div>
    </div>
  );
}

export default function InformacionSistema() {
  const izquierda = capacidades.slice(0, 3);
  const derecha = capacidades.slice(3);

  return (
    <section className="billing-page info-sistema">
      <div className="billing-heading info-sistema__heading">
        <span className="dashboard-eyebrow">Sistema</span>
        <h1>Información</h1>
        <p>Propósito de la plataforma y créditos de desarrollo para North Services &amp; Rental Tools.</p>
      </div>

      <div className="info-mapa" aria-label="Mapa de la plataforma">
        <div className="info-mapa__lado info-mapa__lado--izq">
          {izquierda.map((item) => <Burbuja key={item.titulo} {...item} lado="izq" />)}
        </div>

        <div className="info-mapa__centro">
          <div className="info-core">
            <div className="info-core__glow" aria-hidden="true" />
            <span className="info-core__badge"><FiCompass aria-hidden="true" /> Plataforma IA</span>
            <h2 className="info-core__title">North Services &amp; Rental Tools</h2>
            <p className="info-core__text">
              North Services AI Assistant es una plataforma impulsada por inteligencia artificial, creada para acompañar al equipo en su trabajo diario. Reúne herramientas e información importante en un solo lugar para trabajar con mayor rapidez, claridad y eficiencia.
            </p>
            <div className="info-core__dev">
              <span className="info-core__dev-icon" aria-hidden="true"><FiUser /></span>
              <div>
                <span className="info-core__dev-label">Desarrollado por</span>
                <strong className="info-core__dev-name">Kevin Nizama Araujo</strong>
              </div>
            </div>
            <div className="info-core__contact">
              <a href="mailto:kevinnizama21@gmail.com" className="info-sistema__contact-link"><FiMail aria-hidden="true" /><span>kevinnizama21@gmail.com</span></a>
              <a href="https://wa.me/51970199625" className="info-sistema__contact-link" target="_blank" rel="noopener noreferrer"><FiMessageCircle aria-hidden="true" /><span>+51 970 199 625</span></a>
            </div>
          </div>
        </div>

        <div className="info-mapa__lado info-mapa__lado--der">
          {derecha.map((item) => <Burbuja key={item.titulo} {...item} lado="der" />)}
        </div>
      </div>
    </section>
  );
}