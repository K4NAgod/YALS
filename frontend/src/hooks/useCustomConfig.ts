import { useState, useEffect } from 'react';

export interface CustomConfig {
  pageTitle: string;
  footerRightText: string;
  faviconPath: string;
  logoPath: string;
}

const defaultConfig: CustomConfig = {
  pageTitle: 'Yet Another Looking Glass',
  footerRightText: '',
  faviconPath: '',
  logoPath: '',
};

// Only accept string values for known keys, so a malformed config.json cannot
// inject objects/arrays into places that render them.
function sanitize(data: unknown): Partial<CustomConfig> {
  if (!data || typeof data !== 'object') return {};
  const out: Partial<CustomConfig> = {};
  for (const key of Object.keys(defaultConfig) as (keyof CustomConfig)[]) {
    const v = (data as Record<string, unknown>)[key];
    if (typeof v === 'string') out[key] = v.trim();
  }
  return out;
}

// useCustomConfig returns the defaults immediately and merges /custom/config.json
// once it arrives, so the app never blocks its first paint on this request.
export const useCustomConfig = () => {
  const [config, setConfig] = useState<CustomConfig>(defaultConfig);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/custom/config.json', { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: unknown) => setConfig({ ...defaultConfig, ...sanitize(data) }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        console.warn('Failed to load custom config, using defaults:', err);
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });
    return () => controller.abort();
  }, []);

  return { config, isLoading };
};
