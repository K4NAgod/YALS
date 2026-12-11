import { Settings } from 'lucide-react';
import { CustomConfig } from '../hooks/useCustomConfig';
import { ThemeToggle } from './ThemeToggle';

interface PageHeaderProps {
  config: CustomConfig;
  active: 'home' | 'status' | 'probes';
}

// Shared top navigation for the public pages (looking glass / status / probes).
export function PageHeader({ config, active }: PageHeaderProps) {
  return (
    <header className="app-header">
      <div className="container max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 w-full">
        <div className="header-content">
          <div className="header-left">
            {config.logoPath && (
              <a href="/" className="logo-container" aria-label="Looking Glass home">
                <img src={config.logoPath} alt="" className="logo-image" />
              </a>
            )}
            <a href="/" className="app-title" aria-label="Looking Glass home">
              <h1 className="title-large">Looking Glass</h1>
            </a>
            <nav className="page-nav" aria-label="Pages">
              <a href="/" className={`page-nav-link ${active === 'home' ? 'active' : ''}`} aria-current={active === 'home' ? 'page' : undefined}>Tools</a>
              <a href="/status" className={`page-nav-link ${active === 'status' ? 'active' : ''}`} aria-current={active === 'status' ? 'page' : undefined}>Status</a>
              <a href="/probes" className={`page-nav-link ${active === 'probes' ? 'active' : ''}`} aria-current={active === 'probes' ? 'page' : undefined}>Probes</a>
            </nav>
          </div>
          <div className="header-right">
            <ThemeToggle />
            <a href="/control" className="header-gear" title="Control panel" aria-label="Control panel">
              <Settings className="w-5 h-5" />
            </a>
          </div>
        </div>
      </div>
    </header>
  );
}
