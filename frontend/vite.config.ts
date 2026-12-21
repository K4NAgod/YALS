import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const outDir = fileURLToPath(new URL('../web', import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir,
    emptyOutDir: true,
    // Browsers supported by Tailwind CSS v4 (cascade layers, @property,
    // color-mix): Chrome/Edge 111+, Firefox 128+, Safari 16.4+.
    target: ['chrome111', 'edge111', 'firefox128', 'safari16.4'],
    chunkSizeWarningLimit: 1000,
    // Single-page entry: index.html bootstraps the SPA, which routes
    // /control, /status and /probes client-side from window.location.pathname.
    rolldownOptions: {
      output: {
        // Keep framework and icon code in their own long-lived chunks so an
        // app-only change does not invalidate them in browser caches.
        codeSplitting: {
          groups: [
            { name: 'vendor', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/ },
          ],
        },
      },
    },
  },
});
