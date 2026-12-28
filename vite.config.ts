import { defineConfig } from 'vite';

const entries = ['index.html', 'ink.html'];

export default defineConfig({
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**', '**/.work/**', '**/对话档案/**', '**/预演/**', '**/target/**'],
    },
  },
  preview: {
    host: '127.0.0.1',
  },
  optimizeDeps: {
    entries,
  },
  build: {
    rollupOptions: { input: entries },
  },
});
