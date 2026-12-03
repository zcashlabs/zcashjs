// Node loads its fetch classes (Headers, Response) lazily, and loading them needs the
// TextDecoder the simulated React Native environment removes: load them first. Loading
// them also starts undici's WebAssembly HTTP parser asynchronously (Node 22), which
// fails once WebAssembly is removed: one local fetch waits for it to finish.
import { createServer } from 'node:http';

void new Response(null, { headers: new Headers({ 'x-load': '1' }) }).headers.get('x-load');
const server = createServer((_, response) => response.end('ok'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
