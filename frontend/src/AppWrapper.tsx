import { useEffect } from 'react';
import App from './App';
import { useCustomConfig } from './hooks/useCustomConfig';

export function AppWrapper() {
  const { config } = useCustomConfig();

  useEffect(() => {
    if (config.pageTitle) document.title = config.pageTitle;
    // Only touch the favicon when a path is configured; an empty href would make
    // the browser re-request the page itself as the icon.
    const favicon = document.querySelector('link[rel="icon"]');
    if (favicon && config.faviconPath) favicon.setAttribute('href', config.faviconPath);
  }, [config]);

  return <App config={config} />;
}
