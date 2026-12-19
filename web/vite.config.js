import { defineConfig } from 'vite';

export default defineConfig({
  build: { target: 'esnext', outDir: 'dist', emptyOutDir: true },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@fhevm/sdk'], esbuildOptions: { target: 'esnext' } },
});
