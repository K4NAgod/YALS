import { useEffect } from 'react';
import App from './App';
import { useCustomConfig } from './hooks/useCustomConfig';

export function AppWrapper() {
  const { config, isLoading } = useCustomConfig();

  useEffect(() => {
    // Dynamically set page title
    if (config.pageTitle) document.title = config.pageTitle;

    // Dynamically set favicon (only when a path is configured; setting an empty
    // href would make the browser re-request the page itself as the icon).
    const favicon = document.querySelector('link[rel="icon"]');
    if (favicon && config.faviconPath) {
      favicon.setAttribute('href', config.faviconPath);
    }
  }, [config]);

  // Show a theme-aware loading state while config is being fetched (the
  // pre-paint script has already set <html data-theme>).
  if (isLoading) {
    return (
      <div className="app-container items-center justify-center" role="status" aria-live="polite">
        <div className="u-text-muted text-sm">Loading…</div>
      </div>
    );
  }

  return <App config={config} />;
}
