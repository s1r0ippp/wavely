import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

export default defineConfig(({ mode }) => ({
  plugins: [
    react(), tailwindcss(),
    ...(mode === 'tauri' ? [{
      name: 'wavely-tauri-entry',
      transformIndexHtml: {
        order: 'pre',
        handler: () => [{ tag: 'script', attrs: { type: 'module', src: '/src/platform/tauri.js' }, injectTo: 'head-prepend' }],
      },
    }] : []),
  ],
  resolve: {
    alias: mode === 'tauri' ? [
      ...['useAudio', 'useAudioAnalyser', 'useLoudness', 'useTrackFade'].map((name) => ({
        find: new RegExp(`^\\.{1,2}/hooks/${name}(?:\\.js)?$`),
        replacement: fileURLToPath(new URL(`./src/native/${name}.js`, import.meta.url)),
      })),
      { find: /^\.\/components\/SoundSettings(?:\.jsx)?$/, replacement: fileURLToPath(new URL('./src/native/SoundSettings.jsx', import.meta.url)) },
    ] : [],
  },
  build: mode === 'tauri' ? { outDir: '../rust-player/react-dist', emptyOutDir: true } : {},
  base: './',
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
}));
