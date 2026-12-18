const scope = new URL(self.registration.scope)
const CACHE_PREFIX = 'mono-courier-static:' + scope.pathname + ':'
const CACHE_NAME = CACHE_PREFIX + 'v2'
const offline = new URL('offline.html', scope).href
const icons = ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'manifest.webmanifest']
const shellFiles = new Set([offline, ...icons.map(file => new URL(file, scope).href)])
const staticDestinations = new Set(['script', 'style', 'image', 'font', 'manifest', 'worker'])
const isStaticAsset = url => url.origin === scope.origin && !url.search && (shellFiles.has(url.href)
  || (url.pathname.startsWith(scope.pathname + 'assets/')
    && /^[a-zA-Z0-9._-]+\.(?:js|css|woff2?|png|svg|webp)$/.test(url.pathname.slice((scope.pathname + 'assets/').length))))

async function fetchStatic(url) {
  const response = await fetch(url, { credentials: 'omit', cache: 'no-store', redirect: 'error' })
  if (!response.ok) throw new Error('Courier static resource unavailable')
  return response
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    const shell = await fetchStatic(scope.href)
    const html = await shell.clone().text()
    const assets = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
      .map(match => new URL(match[1], scope)).filter(isStaticAsset).map(url => url.href)
    await Promise.all([...new Set([...shellFiles, ...assets])].map(async url => cache.put(url, await fetchStatic(url))))
    await cache.put(scope.href, shell)
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== scope.origin || url.search || url.pathname.startsWith('/courier/v1/')) return
  const navigation = request.mode === 'navigate' && url.href === scope.href
  if (!navigation && (!staticDestinations.has(request.destination) || !isStaticAsset(url))) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    try {
      const response = await fetchStatic(url.href)
      await cache.put(url.href, response.clone())
      return response
    } catch {
      return await cache.match(url.href) || (navigation ? await cache.match(offline) : undefined) || Response.error()
    }
  })())
})
