import { useEffect, useState } from 'react';
import { CustomConfig } from '../hooks/useCustomConfig';

interface PageFooterProps {
  config: CustomConfig;
}

// Shared footer for the public pages (looking glass / status / probes). It pulls
// the version from the public /api/version endpoint itself so every page renders
// an identical footer without threading the value through each page. Because each
// page is a full navigation, the last-known version is cached in localStorage and
// used as the initial value — so the footer shows it immediately instead of
// flashing a placeholder while the fetch is in flight.
// lucide-react v1 dropped brand logos, so the GitHub mark is inlined here.
function GithubMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a10.9 10.9 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

const VERSION_CACHE_KEY = 'yals_version';

const readCachedVersion = (): string => {
  try {
    return localStorage.getItem(VERSION_CACHE_KEY) || '';
  } catch {
    return '';
  }
};

export function PageFooter({ config }: PageFooterProps) {
  const [version, setVersion] = useState(readCachedVersion);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/version', { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { version?: string }) => {
        if (!cancelled && d.version) {
          setVersion(d.version);
          try {
            localStorage.setItem(VERSION_CACHE_KEY, d.version);
          } catch {
            // localStorage may be unavailable (private mode); the in-memory
            // value still renders for this page load.
          }
        }
      })
      .catch(() => {
        // Leave the cached/empty value; a missing version is not worth surfacing.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <footer className="app-footer">
      <div className="container">
        <div className="footer-content">
          <div className="footer-left">
            <a href="https://github.com/K4NAgod/YALS" target="_blank" rel="noopener noreferrer" className="github-link">
              <GithubMark className="w-4 h-4" />
              Powered by YALS
            </a>
            {version && <span className="version-info" title="Server version">{version}</span>}
          </div>
          {config.footerRightText && <div className="footer-right">{config.footerRightText}</div>}
        </div>
      </div>
    </footer>
  );
}
