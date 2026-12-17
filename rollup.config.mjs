import typescript from '@rollup/plugin-typescript';
import resolve from '@rollup/plugin-node-resolve';
import dts from 'rollup-plugin-dts';

export default [
  {
    input: 'src/index.ts',
    output: [
      {
        file: 'dist/index.js',
        format: 'es',
        sourcemap: true,
      },
      {
        file: 'dist/index.cjs',
        format: 'cjs',
        sourcemap: true,
      }
    ],
    plugins: [
      resolve(),
      typescript({
        tsconfig: './tsconfig.json',
        declaration: true,
        declarationDir: 'dist',
        rootDir: 'src',
      }),
    ],
    external: ['astro', 'node:async_hooks'],
  },
  {
    input: 'src/middleware.ts',
    output: [
      {
        file: 'dist/middleware.js',
        format: 'es',
        sourcemap: true,
      },
      {
        file: 'dist/middleware.cjs',
        format: 'cjs',
        sourcemap: true,
      }
    ],
    plugins: [
      resolve(),
      typescript({
        tsconfig: './tsconfig.json',
        declaration: true,
        declarationDir: 'dist',
        rootDir: 'src',
      }),
    ],
    external: ['astro', 'node:async_hooks'],
  },
  {
    input: 'src/client/tk-client.ts',
    output: [
      { file: 'dist/client-init.js', format: 'es', sourcemap: true },
      { file: 'dist/client-init.cjs', format: 'cjs', sourcemap: true },
    ],
    plugins: [
      resolve(),
      typescript({ tsconfig: './tsconfig.json', declaration: false }),
    ],
  },
  {
    input: 'dist/index.d.ts',
    output: [{ file: 'dist/index.d.ts', format: 'es' }],
    plugins: [dts()],
  },
  {
    input: 'dist/middleware.d.ts',
    output: [{ file: 'dist/middleware.d.ts', format: 'es' }],
    plugins: [dts()],
  },
];
