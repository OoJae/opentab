/** Page frame: skip link, header with navigation and theme switch, main landmark, footer notes. */
import { type ReactNode, useEffect, useState } from 'react';
import { Link, useRouter } from '../router.js';
import { Mark, Wordmark } from '../brand/Brand.js';
import { Label } from './ui.js';

type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'opentab-theme';

function storedTheme(): Theme {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** Cycles system → light → dark; remembered in this browser only. */
function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') delete root.dataset['theme'];
    else root.dataset['theme'] = theme;
    try {
      if (theme === 'system') window.localStorage.removeItem(THEME_KEY);
      else window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage can be unavailable (private windows); the choice then lasts for this page only.
    }
  }, [theme]);
  const next: Theme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
  return (
    <button type="button" className="button button-ghost theme-switch" onClick={() => setTheme(next)} aria-label={`Colour theme: ${theme}. Switch to ${next}.`}>
      <span className="theme-word">Theme:{'\u00a0'}</span>
      {theme}
    </button>
  );
}

const NAV: readonly (readonly [string, string])[] = [
  ['/dashboard', 'Dashboard'],
  ['/agents', 'Agents'],
  ['/sellers', 'Sellers'],
  ['/standing', 'Standing'],
  ['/verify', 'Verify'],
  ['/build', 'Build'],
  ['/guides/agent-wallet', 'agentWallet guide'],
];

export function Layout({ children }: { children: ReactNode }) {
  const { location } = useRouter();
  // On phones the navigation folds behind a Menu button; it closes on every page change.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [location.pathname]);
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className={location.pathname === '/' ? 'site-header is-stage' : 'site-header'}>
        <div className="container header-row">
          <Link to="/" className="brand">
            <Mark />
            <Wordmark />
            <span className="visually-hidden">OpenTab</span> <Label kind="testnet" />
          </Link>
          <button
            type="button"
            className="button button-ghost menu-toggle"
            aria-expanded={menuOpen}
            aria-controls="main-nav"
            onClick={() => setMenuOpen((o) => !o)}
          >
            {menuOpen ? 'Close' : 'Menu'}
          </button>
          <nav id="main-nav" aria-label="Main" data-open={menuOpen ? 'true' : 'false'}>
            <ul className="nav-list">
              {NAV.map(([to, text]) => (
                <li key={to}>
                  <Link to={to} aria-current={location.pathname === to || location.pathname.startsWith(`${to}/`) ? 'page' : undefined}>
                    {text}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <ThemeSwitch />
        </div>
      </header>
      <main id="main" tabIndex={-1} className="container">
        {children}
      </main>
      <footer className="site-footer">
        <div className="container">
          <p>
            OpenTab runs on Concordium testnet. Accountable, not endorsed: a line shows that an ID-backed account owns the agent and
            signed its terms; it does not show that the owner will pay. Testnet identities are test-grade.
          </p>
          <p className="muted small">OpenTab never asks for your recovery phrase or private keys. Every signature happens in your wallet.</p>
          <div className="footer-row">
            <Wordmark />
            <Link to="/brand" className="small">
              Brand and assets
            </Link>
          </div>
        </div>
      </footer>
    </>
  );
}
