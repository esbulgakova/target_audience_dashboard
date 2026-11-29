import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const files = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
};

createServer(async (request, response) => {
  const path = request.url.split('?')[0];
  const file = Object.hasOwn(files, path) ? files[path] : null;
  if (!file || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404).end('Not found');
    return;
  }
  try {
    const content = await readFile(new URL('../dist/' + file[0], import.meta.url));
    response.writeHead(200, {
      'Content-Type': file[1] + '; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch {
    response.writeHead(503).end('Run npm run build first');
  }
}).listen(5173, '127.0.0.1', () => {
  console.log('Предпросмотр: http://127.0.0.1:5173 — поиск работает внутри VK.');
});
