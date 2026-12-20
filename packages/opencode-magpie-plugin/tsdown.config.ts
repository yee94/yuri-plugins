import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/model-pricing.ts'],
    format: ['esm'],
    clean: true,
    dts: true,
    platform: 'node',
    target: 'node22',
    outDir: 'dist',
  },
  {
    entry: {
      'gui-experimental': 'src/gui.ts',
    },
    format: ['cjs'],
    dts: false,
    clean: false,
    target: 'es2022',
    platform: 'neutral',
    outDir: 'dist',
    external: [/^@opencode\//, /^node:/, 'solid-js', 'solid-js/web', 'solid-js/store', 'effect'],
    outputOptions: {
      entryFileNames: '[name].cjs',
    },
  },
]);
