import { mkdir, rm, copyFile } from 'node:fs/promises';
import { build } from 'esbuild';

// В хостинг попадут только два готовых файла приложения.
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await build({ entryPoints: ['app.js'], bundle: true, minify: true, outfile: 'dist/app.js' });
await copyFile('index.html', 'dist/index.html');
console.log('Сборка готова: dist/index.html и dist/app.js');
