import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, UserRound } from 'lucide-react';
import SiteHeader from '../components/SiteHeader.jsx';
import Footer from '../components/Footer.jsx';
import ShortenForm from '../components/ShortenForm.jsx';
import { fetchPublicStats } from '../api/client.js';
import { useSession } from '../hooks/useSession.jsx';

function compact(value) {
  if (!Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

const CAPABILITIES = [
  {
    num: '01',
    title: 'Saved history across devices',
    body: 'Sign in and every link you shorten is stored to your account — searchable, editable, and ready whenever you need to update a destination.',
  },
  {
    num: '02',
    title: 'Expiry on your schedule',
    body: 'Set a link to retire after an hour, a week, or a specific date. Change or clear expiration at any time without breaking your workflow.',
  },
  {
    num: '03',
    title: 'Strict owner isolation',
    body: 'Links created while signed in belong strictly to your account. Other users cannot list, inspect, retarget, or disable them.',
  },
];

export default function Landing() {
  const [stats, setStats] = useState(null);
  const { user } = useSession();

  useEffect(() => {
    let cancelled = false;
    fetchPublicStats()
      .then((data) => { if (!cancelled) setStats(data); })
      .catch(() => { if (!cancelled) setStats({ totalLinks: null, totalClicks: null, activeLinks: null }); });
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="landing">
      <SiteHeader />

      <main>
        <section className="hero hero-split">
          <div className="container hero-split-grid">
            <div className="hero-copy">
              <p className="hero-kicker">URL Shortener · L1/L2 Cached Redirects</p>
              <h1 className="hero-title">
                Short links that stay under your control.
              </h1>
              <p className="hero-sub">
                Paste any URL to create a short link immediately — no account
                required. Sign in when you want a permanent history, editable
                destinations, expiry dates, and click breakdowns.
              </p>

              <div className="hero-stats-strip">
                <div className="hero-stat-item">
                  <strong>{stats ? compact(stats.totalLinks) : '—'}</strong>
                  <span>Links created</span>
                </div>
                <div className="hero-stat-item">
                  <strong>{stats ? compact(stats.totalClicks) : '—'}</strong>
                  <span>Clicks served</span>
                </div>
                <div className="hero-stat-item">
                  <strong>{stats ? compact(stats.activeLinks) : '—'}</strong>
                  <span>Active links</span>
                </div>
                <div className="hero-stat-item">
                  <strong>&lt; 10ms</strong>
                  <span>Warm p50</span>
                </div>
              </div>
            </div>

            <div className="hero-tool-card">
              <div className="hero-tool-head">
                <span className="hero-tool-title">Create a short link</span>
                <span className="hero-tool-meta">Base62 or custom alias</span>
              </div>
              <ShortenForm showManageLink />
              <div className="hero-form-footer">
                <span>Free &amp; instant</span>
                <span className="dot-sep" />
                <span>QR code included</span>
                <span className="dot-sep" />
                <span>Optional expiry</span>
              </div>
            </div>
          </div>
        </section>

        <section className="section editorial-section">
          <div className="container editorial-grid">
            <div className="editorial-intro">
              <p className="section-label">Accounts &amp; Control</p>
              <h2>Public to shorten. Private to manage.</h2>
              <p>
                Anonymous links work right away. Creating an account keeps your
                history organized and gives you full lifecycle control.
              </p>
            </div>

            <ol className="capability-list">
              {CAPABILITIES.map(({ num, title, body }) => (
                <li key={num} className="capability-row">
                  <span className="capability-num">{num}</span>
                  <div>
                    <h3>{title}</h3>
                    <p>{body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="cta-section">
          <div className="container">
            <div className="cta-banner">
              <div>
                <h2>{user ? 'Your dashboard is ready.' : 'Keep all your links in one place.'}</h2>
                <p>
                  {user
                    ? 'Manage destinations, expiry dates, QR codes, and click analytics.'
                    : 'Sign in with Google, GitHub, or email. Existing links stay untouched.'}
                </p>
              </div>
              <div className="cta-actions">
                {user ? (
                  <Link to="/dashboard" className="btn btn-primary">
                    <UserRound size={16} />
                    Open dashboard
                  </Link>
                ) : (
                  <>
                    <Link to="/register" className="btn btn-primary">
                      Create account
                      <ArrowRight size={16} />
                    </Link>
                    <Link to="/login" className="btn btn-ghost">Sign in</Link>
                  </>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>

      <Footer />
    </div>
  );
}
