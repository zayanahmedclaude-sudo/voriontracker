import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Tauri expects a fixed dev port and a relative production base.
export default defineConfig({
  plugins: [react()],
  base: './',
  clearScreen: false,
  server: { port: 5174, strictPort: true },
  build: {
    outDir: 'dist',
    target: 'es2021',
    sourcemap: false,
    // One small bundle: the window is created on demand, so load time matters.
    cssCodeSplit: false,
  },
});
