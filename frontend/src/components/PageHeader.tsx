import { Settings } from 'lucide-react';
import { CustomConfig } from '../hooks/useCustomConfig';
import { ThemeToggle } from './ThemeToggle';
import { BrandMark } from './BrandMark';

interface PageHeaderProps {
  config: CustomConfig;
  active: 'home' | 'status' | 'probes';
}

const NAV: { key: PageHeaderProps['active']; href: string; label: string }[] = [
  { key: 'home', href: '/', label: 'Tools' },
  { key: 'status', href: '/status', label: 'Status' },
  { key: 'probes', href: '/probes', label: 'Probes' },
];

// Shared top navigation for the public pages (looking glass / status / probes).
export function PageHeader({ config, active }: PageHeaderProps) {
  return (
    <header className="app-header">
      <div className="container">
        <div className="header-content">
          <div className="header-left">
            <a href="/" className="brand" aria-label="Looking Glass home">
              {config.logoPath ? (
                <img src={config.logoPath} alt="" className="brand-logo" />
              ) : (
                <span className="brand-mark"><BrandMark /></span>
              )}
              <span className="brand-title">Looking Glass</span>
            </a>
            <nav className="page-nav" aria-label="Pages">
              {NAV.map((item) => (
                <a
                  key={item.key}
                  href={item.href}
                  className={`page-nav-link${active === item.key ? ' active' : ''}`}
                  aria-current={active === item.key ? 'page' : undefined}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </div>
          <div className="header-right">
            <ThemeToggle />
            <a href="/control" className="icon-button" title="Control panel" aria-label="Control panel">
              <Settings className="w-[18px] h-[18px]" />
            </a>
          </div>
        </div>
      </div>
    </header>
  );
}
