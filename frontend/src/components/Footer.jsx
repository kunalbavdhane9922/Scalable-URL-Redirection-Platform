import { Link } from 'react-router-dom';
import { Logo } from './ui.jsx';

export default function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-grid">
        <div className="footer-brand">
          <Logo />
          <p>
            Fast, reliable short links backed by Fastify, Redis, and PostgreSQL.
          </p>
          <div className="footer-status">
            <span className="pulse-dot" />
            All systems operational
          </div>
        </div>

        <div className="footer-col">
          <h4>Product</h4>
          <Link to="/">Shorten a link</Link>
          <Link to="/login">Sign in</Link>
          <Link to="/register">Create account</Link>
        </div>

        <div className="footer-col">
          <h4>Developers</h4>
          <a href="/api/public/stats" target="_blank" rel="noreferrer">Public stats API</a>
          <a href="/health" target="_blank" rel="noreferrer">Service health</a>
          <Link to="/dashboard">Dashboard</Link>
        </div>

        <div className="footer-col">
          <h4>Stack</h4>
          <span className="footer-muted">Cloudflare Tunnel ready</span>
          <span className="footer-muted">Self-hostable</span>
          <span className="footer-muted">v2.0</span>
        </div>
      </div>

      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} Shortly</span>
        <span>Fastify · PostgreSQL · Redis</span>
      </div>
    </footer>
  );
}
