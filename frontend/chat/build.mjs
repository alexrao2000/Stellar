import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const directory = fileURLToPath(new URL('.', import.meta.url));
const asset = new URL('../../scripts/static/chat.js', import.meta.url);
const licenses = await Promise.all(['react', 'react-dom', 'scheduler'].map(
  name => readFile(new URL('node_modules/' + name + '/LICENSE', import.meta.url), 'utf8'),
));
const { outputFiles: [output] } = await build({
  absWorkingDir: directory,
  entryPoints: ['index.tsx'],
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  external: ['/app-assets/*'],
  banner: { js: '/* Generated from frontend/chat. Build with npm --prefix frontend/chat run build.\n' +
    [...new Set(licenses)].join('\n') + '*/' },
});

if (process.argv.includes('--check')) {
  const existing = await readFile(asset);
  if (!existing.equals(Buffer.from(output.contents))) {
    console.error('Chat bundle is out of date. Run npm --prefix frontend/chat run build.');
    process.exitCode = 1;
  }
} else {
  await writeFile(asset, output.contents);
}
