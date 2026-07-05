import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'path';

/**
 * Portable build: everything (JS, CSS, icons) inlined into ONE self-contained HTML file
 * that runs directly from file:// with no server and no install. Output: portable/Stratum.html
 */
export default defineConfig({
  base: './',
  plugins: [react(), viteSingleFile()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir: 'portable',
    sourcemap: false,
    target: 'es2022',
    minify: 'esbuild',
  },
});
