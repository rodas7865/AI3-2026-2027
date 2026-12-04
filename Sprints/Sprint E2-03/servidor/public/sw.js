importScripts('/bd.js', '/sincronizacao.js');

const CACHE_INTERFACE = 'interface-v1';
const FICHEIROS_INTERFACE = [
  '/',
'/index.html',
'/estilos.css',
'/app.js',
'/bd.js',
'/formulario.js',
'/manifest.webmanifest',
'/icones/icone-192.png',
'/icones/icone-512.png'
];

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches
    .open(CACHE_INTERFACE)
    .then((cache) => cache.addAll(FICHEIROS_INTERFACE))
    .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    caches
    .keys()
    .then((chaves) =>
    Promise.all(
      chaves
      .filter((chave) => chave !== CACHE_INTERFACE)
      .map((chave) => caches.delete(chave))
    )
    )
    .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (evento) => {
  const pedido = evento.request;
  if (pedido.method !== 'GET') return;

  const url = new URL(pedido.url);

  // Nunca guardar pedidos /v1/ na Cache API
  if (url.origin === self.location.origin && url.pathname.startsWith('/v1/')) {
    return;
  }

  // Mosaicos de mapas e recursos externos: network-only
  if (url.origin !== self.location.origin) {
    return;
  }

  // Interface da aplicação: cache-first
  evento.respondWith(
    caches.match(pedido).then((emCache) => {
      if (emCache) return emCache;
      return fetch(pedido).then((respostaRede) => {
        if (respostaRede && respostaRede.status === 200 && respostaRede.type === 'basic') {
          const copia = respostaRede.clone();
          caches.open(CACHE_INTERFACE).then((cache) => cache.put(pedido, copia));
        }
        return respostaRede;
      });
    })
  );
});

self.addEventListener('sync', (evento) => {
  if (evento.tag === 'sincronizar-reporta') {
    evento.waitUntil(self.executarSincronizacao());
  }
});

self.addEventListener('message', (evento) => {
  if (evento.data && evento.data.tipo === 'sincronizar') {
    evento.waitUntil(self.executarSincronizacao());
  }
});
