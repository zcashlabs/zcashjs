// Node loads its fetch classes (Headers, Response) lazily, and loading them needs the
// TextDecoder the simulated React Native environment removes: load them first.
void new Response(null, { headers: new Headers({ 'x-load': '1' }) }).headers.get('x-load');
