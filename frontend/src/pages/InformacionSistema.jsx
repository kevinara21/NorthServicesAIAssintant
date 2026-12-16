import { FiActivity, FiCpu, FiExternalLink, FiFolder, FiLayers, FiMail, FiMessageCircle, FiServer, FiSearch, FiUser } from 'react-icons/fi';
import { LuSatelliteDish } from 'react-icons/lu';
import { SiExpress, SiFirebase, SiGooglegemini, SiGoogledrive, SiMongodb, SiNodedotjs, SiReact, SiVite } from 'react-icons/si';

const capacidades = [
  { icon: FiSearch, titulo: 'Información al instante', texto: 'Consulta información de la empresa de forma rápida y clara para resolver dudas del día a día.', color: 'blue' },
  { icon: FiFolder, titulo: 'Documentos en un solo lugar', texto: 'Encuentra manuales y recursos internos fácilmente, con el material del equipo siempre a la mano.', color: 'green' },
  { icon: FiActivity, titulo: 'Datos técnicos y operativos', texto: 'Revisa información organizada para comprender cada situación y tomar decisiones con confianza.', color: 'amber' },
  { icon: LuSatelliteDish, titulo: 'Gestión de Starlink', texto: 'Administra equipos Starlink y da seguimiento a pagos, estado y servicios desde un mismo espacio.', color: 'cyan' },
  { icon: FiLayers, titulo: 'Procesos más ordenados', texto: 'Centraliza actividades internas para una gestión más eficiente, clara y fácil de seguir.', color: 'violet' },
  { icon: FiCpu, titulo: 'Asistente inteligente', texto: 'Obtén apoyo con inteligencia artificial para resolver consultas, encontrar información y agilizar tareas del día a día.', color: 'red' },
];

// Tecnologías y servicios que sostienen la plataforma. Se agrupan por capa
// para que la página también sirva como referencia técnica rápida.
const tecnologias = [
  { icon: SiReact, nombre: 'React', detalle: 'Interfaz de usuario', grupo: 'Frontend' },
  { icon: SiVite, nombre: 'Vite', detalle: 'Desarrollo y compilación', grupo: 'Frontend' },
  { icon: SiNodedotjs, nombre: 'Node.js', detalle: 'Entorno del servidor', grupo: 'Backend' },
  { icon: SiExpress, nombre: 'Express', detalle: 'API y rutas de negocio', grupo: 'Backend' },
  { icon: SiFirebase, nombre: 'Firebase', detalle: 'Autenticación y perfiles', grupo: 'Datos' },
  { icon: SiMongodb, nombre: 'MongoDB Atlas', detalle: 'Conocimiento y búsqueda RAG', grupo: 'Datos' },
  { icon: SiGooglegemini, nombre: 'Gemini', detalle: 'Generación de respuestas e IA', grupo: 'Inteligencia artificial' },
  { icon: SiGoogledrive, nombre: 'Google Drive', detalle: 'Lectura de reportes operativos', grupo: 'Integraciones' },
  { icon: LuSatelliteDish, nombre: 'Starlink', detalle: 'Servicios y pagos', grupo: 'Integraciones' },
  { icon: FiServer, nombre: 'cPanel / MySQL', detalle: 'Inventarios del hosting', grupo: 'Integraciones' },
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
        <h1>Acerca de</h1>
        <p>Propósito de la plataforma, tecnologías utilizadas y créditos de desarrollo para North Services &amp; Rental Tools.</p>
      </div>

      <div className="info-mapa" aria-label="Mapa de la plataforma">
        <div className="info-mapa__lado info-mapa__lado--izq">
          {izquierda.map((item) => <Burbuja key={item.titulo} {...item} lado="izq" />)}
        </div>

        <div className="info-mapa__centro">
          <div className="info-core">
            <div className="info-core__meta">
              <span className="info-core__version">Versión 1.0</span>
            </div>
            <h2 className="info-core__title">North Services AI Assistant</h2>
            <p className="info-core__text">
              Una plataforma impulsada por inteligencia artificial, creada para acompañar al equipo en su trabajo diario. Reúne herramientas e información importante en un solo lugar para trabajar con mayor rapidez, claridad y eficiencia.
            </p>
            <div className="info-core__dev">
              <span className="info-core__dev-icon" aria-hidden="true"><FiUser /></span>
              <div>
                <span className="info-core__dev-label">Desarrollado por</span>
                <strong className="info-core__dev-name">
                  <a
                    href="https://kevinara21.netlify.app/"
                    className="info-core__dev-link"
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Ver la página del desarrollador"
                  >
                    Kevin Nizama Araujo
                    <FiExternalLink aria-hidden="true" />
                  </a>
                </strong>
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

      <div className="info-tech" aria-label="Tecnologías utilizadas en la plataforma">
        <div className="info-tech__heading">
          <span className="dashboard-eyebrow">Stack</span>
          <h2>Tecnologías usadas</h2>
          <p>Herramientas que impulsan el asistente, la gestión de datos y las integraciones de la plataforma.</p>
        </div>
        <ul className="info-tech__grid">
          {tecnologias.map(({ icon: Icon, nombre, detalle, grupo }) => (
            <li className="info-tech__card" key={nombre}>
              <span className="info-tech__icon" aria-hidden="true"><Icon /></span>
              <div className="info-tech__body">
                <strong>{nombre}</strong>
                <span>{detalle}</span>
                <span className="info-tech__group">{grupo}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
