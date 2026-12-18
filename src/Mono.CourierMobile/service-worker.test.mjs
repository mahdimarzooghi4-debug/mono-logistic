import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const src = readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8')
const origin = 'https://mono.invalid'
const scope = origin + '/courier-app/'

function worker({ online = true } = {}) {
  const handlers = new Map()
  const data = new Map()
  const requests = []
  const deleted = []
  let currentCache
  const browserCache = {
    put: async (url, response) => data.set(url, response),
    match: async url => data.get(url),
  }
  runInNewContext(src, {
    URL, Set, Response,
    self: {
      registration: { scope },
      addEventListener: (name, fn) => handlers.set(name, fn),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    fetch: async (url, options) => {
      requests.push([url, options])
      if (!online) throw new Error('test network down')
      return new Response(url === scope
        ? '<script src="/courier-app/assets/main-ab.js"></script><link href="/operations/private.js"><script src="https://elsewhere.invalid/courier-app/assets/no.js"></script>'
        : 'static', { status: 200 })
    },
    caches: {
      open: async name => { currentCache = name; return browserCache },
      keys: async () => ['mono-courier-static:/courier-app/:v1', 'mono-courier-static:/courier-app/:v2',
        'mono-courier-static:/:v1', 'merchant-static-v1'],
      delete: async name => { deleted.push(name); return true },
    },
  })
  const dispatch = (name, request) => {
    let promise
    const handle = value => { promise = value }
    handlers.get(name)({ request, waitUntil: handle, respondWith: handle })
    return promise
  }
  return { dispatch, data, requests, deleted, cache: () => currentCache }
}

test('install and eviction are confined to the courier application scope without credentials', async () => {
  const w = worker()
  await w.dispatch('install')
  assert.equal(w.cache(), 'mono-courier-static:/courier-app/:v2')
  assert(w.data.has(scope))
  assert(w.data.has(scope + 'assets/main-ab.js'))
  assert(w.data.has(scope + 'offline.html'))
  assert(w.requests.every(([url, opts]) => url.startsWith(scope)
    && opts.credentials === 'omit' && opts.cache === 'no-store' && opts.redirect === 'error'))
  await w.dispatch('activate')
  assert.deepEqual(w.deleted, ['mono-courier-static:/courier-app/:v1'])
})

test('worker does not intercept APIs, writes, query views or off-path resources', async () => {
  const w = worker()
  for (const [path, destination, mode, method = 'GET'] of [
    ['/courier/v1/session', '', 'cors'], ['/v1/branches', '', 'cors'], ['/operations/v1/x', '', 'cors'],
    ['/merchant/', '', 'navigate'], ['/', '', 'navigate'], ['/courier-app/unknown/', '', 'navigate'],
    ['/courier-app/?demo=1', '', 'navigate'], ['/courier-app/v1/session', 'script', 'cors'],
    ['/courier-app/assets/main-ab.js?token=granted', 'script', 'cors'],
    ['/courier-app/assets/main-ab.js', 'script', 'cors', 'POST'],
    ['https://elsewhere.invalid/courier-app/assets/t.js', 'script', 'cors'],
  ]) assert.equal(w.dispatch('fetch', { url: new URL(path, origin).href, mode, destination, method }), undefined)
  assert.equal(w.requests.length, 0)
  assert(await w.dispatch('fetch', { url: scope + 'assets/main-ab.js', mode: 'cors', destination: 'script', method: 'GET' }))
})

test('only the exact courier start URL falls back to the offline page', async () => {
  const w = worker({ online: false })
  w.data.set(scope + 'offline.html', new Response('courier offline'))
  const response = await w.dispatch('fetch', { url: scope, mode: 'navigate', destination: 'document', method: 'GET' })
  assert.equal(await response.text(), 'courier offline')
  assert.equal(w.dispatch('fetch', { url: origin + '/merchant/', mode: 'navigate', destination: 'document', method: 'GET' }), undefined)
})
