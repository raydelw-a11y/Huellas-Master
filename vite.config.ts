import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { normalizerId } from './scripts/normalizerId.mjs';

export default defineConfig(({ command }) => {
  const now = new Date();
  const buildTime = now.toLocaleTimeString('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const buildDate = now.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
  });

  const nyParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const nyHour = nyParts.hour === '24' ? '00' : nyParts.hour;
  const buildVersionId = `${nyParts.month}${nyParts.day}${nyHour}${nyParts.minute}${nyParts.second}`;

  return {
    plugins: [
      react(),
      tailwindcss(),
      ...(command === 'build' ? [viteSingleFile()] : []),
      {
        name: 'inject-build-version-meta',
        transformIndexHtml(html) {
          return html
            .replace(
              /(<meta\s+name="app-build-version"\s+content=")[^"]+("\s*\/?>)/i,
              `$1${buildVersionId}$2`
            )
            .replace(
              /(var\s+CURRENT_BUILD\s*=\s*')[^']+(';)/i,
              `$1${buildVersionId}$2`
            );
        },
      },
    ],
    define: {
      __BUILD_TIMESTAMP__: JSON.stringify(`${buildTime} - ${buildDate}`),
      // P2.2a: the client normalizer's id; the server runs the normalized echo only for bodies of its own build
      __NORMALIZER_ID__: JSON.stringify(normalizerId(__dirname)),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      watch: {
        ignored: ['**/data/**', '**/dist/**', '**/docs/**', '**/chrome-extension/**', '**/*.log'],
      },
    },
  };
});
