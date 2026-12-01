/* Vistoria Campo: guarda os arquivos do aplicativo no aparelho para ele abrir sem internet.
   A versão abaixo precisa ser a mesma do app.js. Mudou qualquer arquivo do aplicativo, muda a versão. */
const VERSAO = '1.3.2';
const CACHE = 'vg-campo-' + VERSAO;
const ARQUIVOS = ['./', 'index.html', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'];

self.addEventListener('install', (ev) => {
  // Busca tudo de novo na rede (sem aproveitar cópia velha do navegador). Se um arquivo falhar, a instalação inteira falha
  // e a versão anterior continua valendo: o aplicativo nunca fica pela metade.
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQUIVOS.map((u) => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil((async () => {
    for (const nome of await caches.keys()) if (nome.startsWith('vg-campo-') && nome !== CACHE) await caches.delete(nome);
    await self.clients.claim();
  })());
});

// A versão nova só assume quando o técnico toca em "Atualizar agora": nada troca no meio de uma vistoria.
self.addEventListener('message', (ev) => { if (ev.data && ev.data.tipo === 'ativar') self.skipWaiting(); });

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;                       // envios ao receptor passam direto
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  ev.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (req.mode === 'navigate') {
      const pagina = await cache.match('index.html');
      if (pagina) return pagina;
    }
    const guardado = await cache.match(req, { ignoreSearch: true });
    if (guardado) return guardado;
    try { return await fetch(req); }
    catch (e) {
      const pagina = req.mode === 'navigate' ? await cache.match('index.html') : null;
      return pagina || new Response('Sem conexão.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
