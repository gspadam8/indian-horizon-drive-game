import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

export default defineConfig({
  root,
  logLevel: 'warn',
  resolve: {
    alias: [
      { find: /^(.*)core\/Textures$/, replacement: path.join(here, 'texstub.ts') },
    ],
  },
  build: {
    ssr: path.join(here, 'entry.ts'),
    outDir: path.join(here, 'dist'),
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    rollupOptions: { external: ['three'] },
  },
});
