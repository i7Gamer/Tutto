/**
 * The hand-written service worker (src/sw.js).
 *
 * It runs in a worker global that jsdom does not provide, so the harness below
 * installs a `self`, a `caches` and a `fetch` before importing the module — the
 * module registers its listeners at import time (deliberately: see the comment
 * on the install handler), so they are captured as it evaluates.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SHA256_INTEGRITY_PREFIX } from './swPrecache.js';

const ORIGIN = 'https://tutto.example';
const sri = value => SHA256_INTEGRITY_PREFIX + createHash('sha256').update(value).digest('base64');
const DIST = join(process.cwd(), 'dist');
const GENERATED_WORKER = join(DIST, 'sw.js');
const SHELL = `${ORIGIN}/index.html`;

const DEFAULT_MANIFEST = [
  { url: 'index.html', revision: 'r1', startup: true },
  { url: 'assets/index-aaa111.js', revision: null, startup: true },
  { url: 'assets/index-aaa111.css', revision: null, startup: true },
  { url: 'manifest.webmanifest', revision: 'r2' },
];

// A cache store backed by Maps, keyed in insertion order — the spec orders
// CacheStorage.keys() by creation, which the retention rule below relies on.
const makeCacheStorage = () => {
  const stores = new Map();
  const openStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  return {
    stores,
    open: async (name) => {
      const store = openStore(name);
      return {
        put: async (url, response) => { store.set(String(url), response); },
        match: async (url) => store.get(String(url)),
        delete: async (url) => store.delete(String(url)),
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (url) => {
      for (const store of stores.values()) {
        const hit = store.get(String(url));
        if (hit) return hit;
      }
      return undefined;
    },
  };
};

const OK_STATUS = 200;
const BAD_GATEWAY_STATUS = 502;
/** What a 30x looks like to a worker: redirect mode 'manual' opacifies it. */
const OPAQUE_REDIRECT = { type: 'opaqueredirect', status: 0 };

const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

// contentType defaults to the app shell's: every response these tests build
// stands in for a document unless it says otherwise, which is what the
// pre-existing navigation cases have always meant.
const makeResponse = (body, { ok = true, status = ok ? OK_STATUS : BAD_GATEWAY_STATUS, type = 'basic', contentType = HTML_CONTENT_TYPE } = {}) => ({
  ok,
  status,
  type,
  body,
  headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
  async text() { return body; },
  async arrayBuffer() { return new TextEncoder().encode(body).buffer; },
  clone() { return makeResponse(body, { ok, status, type, contentType }); },
});

/** The browser follows this itself — the worker only has to hand it back. */
const makeOpaqueRedirect = () => makeResponse(null, { ok: false, ...OPAQUE_REDIRECT });

/** A fetch event whose respondWith/waitUntil promises the test can await. */
const makeEvent = (request) => {
  const event = { request, responses: [], waited: [] };
  event.respondWith = (p) => event.responses.push(p);
  event.waitUntil = (p) => event.waited.push(p);
  return event;
};

const makeRequest = (url, { mode = 'no-cors', method = 'GET' } = {}) => ({ url, mode, method });

let listeners;
let cacheStorage;
let fetchMock;

const loadSw = async ({ manifest = DEFAULT_MANIFEST, storage = makeCacheStorage(), built = false } = {}) => {
  listeners = {};
  cacheStorage = storage;
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('self', {
    __WB_MANIFEST: manifest,
    location: { href: `${ORIGIN}/index.html`, origin: ORIGIN },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn().mockResolvedValue(undefined) },
  });
  vi.stubGlobal('caches', cacheStorage);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('Response', { error: () => makeResponse('network-error', { ok: false }) });
  vi.resetModules();
  if (built) {
    // Run the actual classic script with Workbox's emitted manifest, using
    // the same in-memory cache and fetch as the source-level cases.
    runInNewContext(readFileSync(GENERATED_WORKER, 'utf8'), {
      self, caches: storage, fetch: fetchMock, URL, crypto: webcrypto, btoa,
    });
  } else {
    await import('./sw.js');
  }
};

/** Runs install and returns the name of the cache it filled. */
const runInstall = async () => {
  const event = makeEvent(null);
  listeners.install(event);
  await Promise.all(event.waited);
  const names = await cacheStorage.keys();
  return names[names.length - 1];
};

const runActivate = async () => {
  const event = makeEvent(null);
  listeners.activate(event);
  await Promise.all(event.waited);
};

const runFetch = async (request) => {
  const event = makeEvent(request);
  listeners.fetch(event);
  if (event.responses.length === 0) return { handled: false, response: undefined };
  const response = await event.responses[0];
  // The asset handler repairs a precache hole through waitUntil rather than
  // awaiting the write inside respondWith (see sw.js) — so the write is only
  // settled once these are, and a test that asserts on the cache must await
  // them or it races the repair.
  await Promise.all(event.waited);
  return { handled: true, response };
};

beforeEach(() => {
  fetchMock = vi.fn(async (input) => makeResponse(`network:${typeof input === 'string' ? input : input.url}`));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('service worker install', () => {
  it.each(['assets/entry-b.js', 'assets/vendor-b.js', 'assets/base-b.css'])(
    'rejects a new shell without its startup file %s, keeping the prior app usable before any repair', async missing => {
      await loadSw();
      const previous = await runInstall();
      const storage = cacheStorage;
      const active = listeners;
      const entry = 'assets/entry-b.js';
      const boot = [entry, 'assets/vendor-b.js', 'assets/base-b.css'];
      const optional = 'assets/lazy-b.js';
      const manifest = [
        { url: 'index.html', revision: 'B', startup: true },
        ...boot.map(url => ({ url, revision: null, startup: true })),
        { url: optional, revision: null },
      ];
      const serveB = broken => async url => {
        if (url === `${ORIGIN}/${broken}`) return makeResponse('unavailable', { ok: false });
        return makeResponse(url === SHELL ? `<script type="module" src="/${entry}"></script>` : 'B');
      };
      fetchMock.mockImplementation(serveB(missing));
      await loadSw({ manifest, storage });
      await expect(runInstall()).rejects.toThrow('startup');
      expect(await storage.keys()).toEqual([previous]);

      // In the real lifecycle a rejected install cannot replace the active worker.
      listeners = active;
      fetchMock.mockRejectedValue(new Error('offline'));
      expect((await runFetch(makeRequest(ORIGIN, { mode: 'navigate' }))).response.body).toBe(`network:${SHELL}`);
      const priorEntry = `${ORIGIN}/assets/index-aaa111.js`;
      expect((await runFetch(makeRequest(priorEntry))).response.body).toBe(`network:${priorEntry}`);

      // The boot graph is complete on retry; a failed optional download doesn't block it.
      fetchMock.mockImplementation(serveB(optional));
      await loadSw({ manifest, storage });
      const next = await runInstall();
      await runActivate();
      fetchMock.mockRejectedValue(new Error('offline'));
      expect((await runFetch(makeRequest(ORIGIN, { mode: 'navigate' }))).response.body).toContain(entry);
      for (const url of boot) expect((await runFetch(makeRequest(`${ORIGIN}/${url}`))).response.body).toBe('B');
      expect(await (await storage.open(next)).match(`${ORIGIN}/${optional}`)).toBeUndefined();
    },
  );

  it.skipIf(!existsSync(GENERATED_WORKER))('installs the built app when the CDN adds an innocent inline script to its HTML', async () => {
    const html = readFileSync(join(DIST, 'index.html'), 'utf8');
    const decorated = html.replace('</body>', '<script>window.edgeReady = true;</script></body>');
    expect(decorated).not.toBe(html);
    let servedShell = decorated;
    fetchMock.mockImplementation(async (url, init) => {
      const bytes = url === SHELL ? servedShell : readFileSync(join(DIST, new URL(url).pathname.slice(1)));
      if (init?.integrity && init.integrity !== sri(bytes)) throw new TypeError('integrity mismatch');
      return makeResponse(bytes);
    });
    await loadSw({ built: true });
    const name = await runInstall();
    expect((await (await cacheStorage.open(name)).match(SHELL)).body).toBe(decorated);
    expect(fetchMock).toHaveBeenCalledWith(SHELL, { cache: 'reload' });
    // The entry filename comes from the generated shell, not the test fixture.
    const [, entry] = html.match(/<script type="module"[^>]* src="([^"]+)"/);
    expect(fetchMock).toHaveBeenCalledWith(ORIGIN + entry, {
      cache: 'reload', integrity: sri(readFileSync(join(DIST, entry.slice(1)))),
    });
    // This also proves the real build emitted its validation metadata. A
    // worker simply removing HTML's digest would pass the happy path above.
    servedShell = decorated.replace(entry, '/assets/index-previous.js');
    await loadSw({ built: true });
    await expect(runInstall()).rejects.toThrow('Cannot install without the app shell');
    expect(await cacheStorage.keys()).toEqual([]);
  });

  describe('installing a generated shell behind an HTML-transforming CDN', () => {
    const script = '/assets/entry-b.js';
    const stylesheet = '/assets/base-b.css';
    const moduleTag = path => `<script type="module" crossorigin src="${path}"></script>`;
    const styleTag = path => `<link rel="stylesheet" href="${path}">`;
    const canonical = `<!doctype html><html><head>${moduleTag(script)}${styleTag(stylesheet)}</head><body></body></html>`;
    const js = 'export default "B"';
    const css = 'body { color: navy; }';
    const manifest = [
      { url: 'index.html', revision: 'B', startup: true, shellRefs: [`module:${script}`, `stylesheet:${stylesheet}`] },
      { url: script, revision: null, startup: true, integrity: sri(js) },
      { url: stylesheet, revision: null, startup: true, integrity: sri(css) },
    ];

    const serve = (shell, servedJs = js, servedCss = css) => {
      fetchMock.mockImplementation(async (input, init) => {
        const path = new URL(typeof input === 'string' ? input : input.url).pathname;
        const body = path === script ? servedJs : path === stylesheet ? servedCss : shell;
        if (init?.integrity && init.integrity !== sri(body)) throw new TypeError('integrity mismatch');
        return makeResponse(body);
      });
    };

    it('keeps the full shell including a benign injected inline script, but still requests asset integrity', async () => {
      const decorated = canonical.replace('</body>', '<script>window.edgeReady = true;</script></body>');
      serve(decorated);
      await loadSw({ manifest });
      const name = await runInstall();
      expect((await (await cacheStorage.open(name)).match(SHELL)).body).toBe(decorated);
      expect(fetchMock).toHaveBeenCalledWith(SHELL, { cache: 'reload' });
      expect(fetchMock).toHaveBeenCalledWith(ORIGIN + script, { cache: 'reload', integrity: sri(js) });
      expect(fetchMock).toHaveBeenCalledWith(ORIGIN + stylesheet, { cache: 'reload', integrity: sri(css) });
    });

    it.each([
      ['module script', 'crossorigin src', 'crossorigin data-note="Build > entry" src'],
      ['stylesheet link', "stylesheet\" href", "stylesheet\" data-note='Build > styles' href"],
    ])('installs with a quoted > in ordinary metadata on the %s', async (_tag, before, after) => {
      const annotated = canonical.replace(before, after);
      expect(annotated).not.toBe(canonical);
      serve(annotated);
      await loadSw({ manifest });
      const name = await runInstall();
      expect((await (await cacheStorage.open(name)).match(SHELL)).body).toBe(annotated);
    });

    it.each([
      ['different module entry', canonical.replace(script, '/assets/entry-a.js'), js, css],
      ['different linked stylesheet with the same module entry', canonical.replace(stylesheet, '/assets/base-a.css'), js, css],
      ['different module bytes', canonical, 'export default "A"', css],
      ['different stylesheet bytes', canonical, js, 'body { color: green; }'],
    ])('rejects a 200 response from another build: %s', async (_reason, shell, servedJs, servedCss) => {
      serve(shell, servedJs, servedCss);
      await loadSw({ manifest });
      await expect(runInstall()).rejects.toThrow();
      expect(await cacheStorage.keys()).toEqual([]);
    });

    it('does not repair a missing current shell with a previous generation returned by an ordinary asset request', async () => {
      serve(canonical);
      await loadSw({ manifest });
      const name = await runInstall();
      cacheStorage.stores.get(name).delete(SHELL);
      const stale = canonical.replace(script, '/assets/entry-a.js');
      serve(stale);
      expect((await runFetch(makeRequest(SHELL))).response.body).toBe(stale);
      expect(await (await cacheStorage.open(name)).match(SHELL)).toBeUndefined();
      serve(canonical);
      await runFetch(makeRequest(SHELL));
      expect((await (await cacheStorage.open(name)).match(SHELL)).body).toBe(canonical);
    });
  });

  it('does not delete the pre-existing cache when reinstalling an identical manifest fails', async () => {
    await loadSw();
    const shared = await runInstall();
    const storage = cacheStorage;
    const store = storage.stores.get(shared);
    const entry = ORIGIN + '/assets/index-aaa111.js';
    store.delete(entry); // Device evicted one necessary file; its offline fetch cannot repair it.
    const shellBefore = store.get(SHELL);
    fetchMock.mockRejectedValue(new Error('offline'));
    await loadSw({ manifest: DEFAULT_MANIFEST, storage });
    await expect(runInstall()).rejects.toThrow('Missing startup file: ' + entry);
    expect(await storage.keys()).toEqual([shared]);
    expect((await (await storage.open(shared)).match(SHELL))).toBe(shellBefore);
  });

  it('requires a listed shell even when a legacy manifest has no startup marker', async () => {
    await loadSw({ manifest: [{ url: 'index.html', revision: 'old' }] });
    fetchMock.mockResolvedValue(makeResponse('unavailable', { ok: false }));
    await expect(runInstall()).rejects.toThrow('Cannot install without the app shell');
    expect(await cacheStorage.keys()).toEqual([]);
  });

  it('only reuses a stable icon whose cached bytes match this build, and never serves an older icon after a failed refresh', async () => {
    const icon = `${ORIGIN}/icons/icon-512.png`;
    const manifestFor = (shell, pixels) => [
      { url: 'index.html', revision: shell },
      { url: icon, revision: null },
      { url: icon, revision: 'icon-' + pixels, integrity: sri(pixels) },
    ];
    const storage = makeCacheStorage();
    const install = async (shell, pixels) => {
      await loadSw({ manifest: manifestFor(shell, pixels), storage });
      return runInstall();
    };
    fetchMock.mockImplementation(async url => makeResponse(url === icon ? 'old pixels' : 'A'));
    const a = await install('A', 'old pixels');
    fetchMock.mockClear();
    const b = await install('B', 'old pixels');
    expect(fetchMock.mock.calls.some(([url]) => url === icon), 'unchanged icon must not use the network').toBe(false);
    expect((await (await storage.open(b)).match(icon)).body).toBe('old pixels');

    fetchMock.mockClear();
    fetchMock.mockImplementation(async input => (typeof input === 'string' ? input : input.url) === icon
      ? makeResponse('offline', { ok: false }) : makeResponse('C'));
    const c = await install('C', 'new pixels');
    expect(fetchMock.mock.calls.some(([url]) => url === icon)).toBe(true);
    expect(await (await storage.open(c)).match(icon)).toBeUndefined();
    expect((await runFetch(makeRequest(icon))).response.ok, 'a retained icon is not a fallback for a different revision').toBe(false);

    // Even when a cache contains a successful response, its name alone is not proof of the bytes.
    await (await storage.open(a)).put(icon, makeResponse('unproven pixels'));
    await (await storage.open(b)).put(icon, makeResponse('unproven pixels'));
    fetchMock.mockClear();
    fetchMock.mockImplementation(async url => makeResponse(url === icon ? 'old pixels' : 'D'));
    const d = await install('D', 'old pixels');
    expect(fetchMock.mock.calls.some(([url]) => url === icon)).toBe(true);
    expect((await (await storage.open(d)).match(icon)).body).toBe('old pixels');
  });

  it('keeps generation A usable offline after failed B install, then activates coherent B', async () => {
    await loadSw();
    const generationA = await runInstall();
    const storage = cacheStorage;
    const listenersA = listeners;
    const assetB = `${ORIGIN}/assets/index-bbb222.js`;
    const manifestB = [{ url: 'index.html', revision: 'b' }, { url: assetB, revision: null }];
    fetchMock.mockImplementation(async (url) => url === SHELL
      ? makeResponse('shell unavailable', { ok: false }) : makeResponse('asset B'));
    await loadSw({ manifest: manifestB, storage });
    await expect(runInstall()).rejects.toThrow('app shell');
    listeners = listenersA;
    fetchMock.mockRejectedValue(new Error('offline'));
    expect((await runFetch(makeRequest(`${ORIGIN}/`, { mode: 'navigate' }))).response.body).toBe(`network:${SHELL}`);
    const assetA = `${ORIGIN}/assets/index-aaa111.js`;
    expect((await runFetch(makeRequest(assetA))).response.body).toBe(`network:${assetA}`);
    expect(storage.stores.has(generationA)).toBe(true);

    fetchMock.mockImplementation(async (url) => makeResponse(url === SHELL ? 'shell B' : 'asset B'));
    await loadSw({ manifest: manifestB, storage });
    await runInstall();
    await runActivate();
    fetchMock.mockRejectedValue(new Error('offline'));
    expect((await runFetch(makeRequest(`${ORIGIN}/`, { mode: 'navigate' }))).response.body).toBe('shell B');
    expect((await runFetch(makeRequest(assetB))).response.body).toBe('asset B');
  });

  it.each(['network', 'http', 'storage'])('rejects an install without its own shell (%s), preserving the old generation', async (failure) => {
    await loadSw();
    const previousName = 'tutto-precache-previous';
    cacheStorage.stores.set(previousName, new Map([[SHELL, makeResponse('old installed shell')]]));
    if (failure === 'storage') {
      const realOpen = cacheStorage.open.bind(cacheStorage);
      vi.spyOn(cacheStorage, 'open').mockImplementation(async (name) => {
        const cache = await realOpen(name);
        return { ...cache, put: async (url, response) => {
          if (url === SHELL) throw new Error('quota');
          return cache.put(url, response);
        } };
      });
    } else {
      fetchMock.mockImplementation(async (url) => {
        if (url !== SHELL) return makeResponse(`network:${url}`);
        if (failure === 'network') throw new Error('offline');
        return makeResponse('unavailable', { ok: false });
      });
    }
    await expect(runInstall()).rejects.toThrow('app shell');
    expect(await cacheStorage.keys()).toEqual([previousName]);
    expect(cacheStorage.stores.get(previousName).get(SHELL).body).toBe('old installed shell');
  });

  it('precaches every manifest entry, resolved against the worker scope', async () => {
    await loadSw();
    const cacheName = await runInstall();

    const store = cacheStorage.stores.get(cacheName);
    expect([...store.keys()].sort()).toEqual([
      `${ORIGIN}/assets/index-aaa111.css`,
      `${ORIGIN}/assets/index-aaa111.js`,
      SHELL,
      `${ORIGIN}/manifest.webmanifest`,
    ]);
    // NOT skipWaiting: installing must not take control. See the message
    // handler's own tests below.
    expect(self.skipWaiting).not.toHaveBeenCalled();
  });

  // The worker used to call skipWaiting() unconditionally in install, so a new
  // build took over the instant it finished installing — every open tab
  // reloaded at a moment nobody chose, mid-turn included, and a second reload
  // followed whenever the edge briefly served the previous sw.js again. The
  // page owns the decision now (src/utils/swUpdate.ts applies it only when a
  // reload would interrupt nothing).
  describe('taking over only when the page asks', () => {
    it('skips waiting when the page sends SKIP_WAITING', async () => {
      await loadSw();

      listeners.message({ data: { type: 'SKIP_WAITING' } });

      expect(self.skipWaiting).toHaveBeenCalled();
    });

    it('ignores any other message, and one with no data at all', async () => {
      await loadSw();

      listeners.message({ data: { type: 'SOMETHING_ELSE' } });
      listeners.message({ data: null });
      listeners.message({});

      expect(self.skipWaiting).not.toHaveBeenCalled();
    });

    it('keeps serving the running build until then', async () => {
      // The whole point: a worker that has installed but not been asked to
      // take over leaves the page it is running under alone.
      await loadSw();
      await runInstall();

      expect(self.skipWaiting).not.toHaveBeenCalled();
    });
  });

  it('fetches a URL the manifest lists twice only once', async () => {
    // The build's glob picks up the icons and the webmanifest that
    // vite-plugin-pwa also injects from its own `manifest` config, so the real
    // manifest carries four duplicates — and one of them is a 138 KB icon.
    // Fetching each pair twice spends a phone's data for nothing on every
    // deploy, since the second put just overwrites the first.
    await loadSw({
      manifest: [
        { url: 'index.html', revision: 'r1' },
        { url: 'icons/icon-512.png', revision: null },
        { url: 'icons/icon-512.png', revision: 'r3' },
      ],
    });
    const cacheName = await runInstall();

    const icon = `${ORIGIN}/icons/icon-512.png`;
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === icon)).toHaveLength(1);
    expect([...cacheStorage.stores.get(cacheName).keys()].sort()).toEqual([icon, SHELL]);
  });

  it('keeps the rest of the precache when optional CSS cannot be fetched', async () => {
    const optionalCss = 'assets/stats-bbb222.css';
    fetchMock = vi.fn(async (url) => (String(url).endsWith(optionalCss)
      ? Promise.reject(new Error('offline'))
      : makeResponse('ok')));
    await loadSw({ manifest: [...DEFAULT_MANIFEST, { url: optionalCss, revision: null }] });
    const cacheName = await runInstall();

    const store = cacheStorage.stores.get(cacheName);
    expect(store.has(`${ORIGIN}/${optionalCss}`)).toBe(false);
    expect(store.has(`${ORIGIN}/assets/index-aaa111.js`)).toBe(true);
  });

  it('names the cache after the manifest, so a changed asset lands in a fresh one', async () => {
    await loadSw();
    const first = await runInstall();

    await loadSw({ manifest: [{ url: 'assets/index-bbb222.js', revision: null }] });
    const second = await runInstall();

    expect(second).not.toBe(first);
  });

  // A7: reusing unchanged precache entries across generations. A hashed asset
  // (revision: null) has its content hash in the filename already, so an
  // identical URL in a retained previous generation is byte-identical content
  // — no need to spend a client's data re-downloading react, vendor, jsQR or
  // the icons on every deploy. Workbox does this; this worker didn't.
  describe('reusing entries from a retained previous generation', () => {
    it('copies a legacy hash-in-filename asset without integrity or a byte digest', async () => {
      await loadSw();
      const digest = vi.spyOn(crypto.subtle, 'digest');
      const asset = `${ORIGIN}/assets/index-aaa111.js`;
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [asset, makeResponse('previous build js')],
      ]));

      const cacheName = await runInstall();

      expect(fetchMock.mock.calls.some(([u]) => u === asset)).toBe(false);
      const stored = await (await cacheStorage.open(cacheName)).match(asset);
      expect(stored.body).toBe('previous build js');
      expect(digest).not.toHaveBeenCalled();
      digest.mockRestore();
    });

    it('fetches a revision-less asset the previous generation does not have', async () => {
      await loadSw();
      // The previous generation exists, but never held this particular asset.
      cacheStorage.stores.set('tutto-precache-previous', new Map());

      const cacheName = await runInstall();

      const asset = `${ORIGIN}/assets/index-aaa111.js`;
      expect(fetchMock.mock.calls.some(([u]) => u === asset)).toBe(true);
      const stored = await (await cacheStorage.open(cacheName)).match(asset);
      expect(stored.body).toBe(`network:${asset}`);
    });

    it('still fetches a revisioned URL with cache: reload even when the previous generation has it', async () => {
      // index.html and the webmanifest change meaning without changing URL, so
      // their revision string is the only thing that says whether they're
      // stale — unlike a hashed asset, an identical URL is not proof of
      // identical content, so they must always be refetched from the network.
      await loadSw();
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [SHELL, makeResponse('previous shell')],
      ]));

      const cacheName = await runInstall();

      const call = fetchMock.mock.calls.find(([u]) => u === SHELL);
      expect(call, 'index.html must still be fetched').toBeDefined();
      expect(call[1]).toEqual({ cache: 'reload' });
      const stored = await (await cacheStorage.open(cacheName)).match(SHELL);
      expect(stored.body).toBe(`network:${SHELL}`);
    });

    it('fetches every entry when there is no previous generation to reuse from', async () => {
      await loadSw();

      await runInstall();

      const fetchedUrls = fetchMock.mock.calls.map(([u]) => u).sort();
      expect(fetchedUrls).toEqual([
        `${ORIGIN}/assets/index-aaa111.css`,
        `${ORIGIN}/assets/index-aaa111.js`,
        SHELL,
        `${ORIGIN}/manifest.webmanifest`,
      ]);
    });

    it('still resolves install when copying a previous-generation hit fails, fetching it from the network instead', async () => {
      // A single-entry manifest: install() runs PRECACHE_URLS concurrently
      // (Promise.all), and with more than one entry another URL's own
      // network-fetch put could race the copy-forward attempt below for the
      // "first put on this cache rejects" trick to target.
      await loadSw({ manifest: [{ url: 'assets/index-aaa111.js', revision: null }] });
      const asset = `${ORIGIN}/assets/index-aaa111.js`;
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [asset, makeResponse('previous build js')],
      ]));

      // The current generation's cache is the FIRST one install() opens
      // (see sw.js) — swap just that one open() call's `put` so its FIRST
      // write (the copy-forward attempt) rejects like a quota error, while
      // the network-fallback path's own put still lands for real, and every
      // other open() (reading the previous generation) is untouched.
      const realOpen = cacheStorage.open.bind(cacheStorage);
      let openCount = 0;
      cacheStorage.open = vi.fn(async (name) => {
        openCount += 1;
        const store = await realOpen(name);
        if (openCount !== 1) return store;
        let putCount = 0;
        return {
          ...store,
          put: async (...args) => {
            putCount += 1;
            if (putCount === 1) throw new Error('quota exceeded');
            return store.put(...args);
          },
        };
      });

      // A plain await, not expect().resolves: install() throwing (the bug)
      // must fail this test the same way any other unexpected rejection
      // would, with the real error surfaced instead of swallowed.
      const cacheName = await runInstall();

      expect(fetchMock.mock.calls.some(([u]) => u === asset), 'the failed copy must fall through to the network').toBe(true);
      const stored = await (await realOpen(cacheName)).match(asset);
      expect(stored.body).toBe(`network:${asset}`);
    });

    it('prefers a non-null revision over null for a URL the manifest lists twice, so a changed icon is not copied forward stale', async () => {
      // vite-plugin-pwa's glob picks the icon up with revision: null (its
      // hashless filename says nothing about content), then its manifest
      // injection lists the SAME URL again with a real hash — and the null
      // entry comes first, so a naive "keep the first occurrence" map would
      // treat the icon as immutable and copy it forward even when its bytes
      // changed.
      const icon = `${ORIGIN}/icons/icon-512.png`;
      const plainAsset = `${ORIGIN}/assets/index-aaa111.js`;
      await loadSw({
        manifest: [
          { url: 'icons/icon-512.png', revision: null },
          { url: 'icons/icon-512.png', revision: 'icon-hash' },
          { url: 'assets/index-aaa111.js', revision: null },
        ],
      });
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [icon, makeResponse('previous icon bytes')],
        [plainAsset, makeResponse('previous build js')],
      ]));

      const cacheName = await runInstall();

      const iconCall = fetchMock.mock.calls.find(([u]) => u === icon);
      expect(iconCall, 'the icon must be fetched, not copied forward, once a revision string is known for it').toBeDefined();
      expect(iconCall[1]).toEqual({ cache: 'reload' });

      // A plain revision-less URL is unaffected and still reused.
      expect(fetchMock.mock.calls.some(([u]) => u === plainAsset)).toBe(false);
      const storedAsset = await (await cacheStorage.open(cacheName)).match(plainAsset);
      expect(storedAsset.body).toBe('previous build js');
    });

    it('reuses an entry from a retained generation and still drops anything older on activate', async () => {
      await loadSw();
      const asset = `${ORIGIN}/assets/index-aaa111.js`;
      // Older than the retention window, and does not hold the asset either —
      // the search must fall through to the generation that does.
      cacheStorage.stores.set('tutto-precache-ancient', new Map());
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [asset, makeResponse('previous js')],
      ]));

      const current = await runInstall();
      expect(fetchMock.mock.calls.some(([u]) => u === asset)).toBe(false);

      await runActivate();

      const remaining = await cacheStorage.keys();
      expect(remaining).toContain(current);
      expect(remaining).toContain('tutto-precache-previous');
      expect(remaining).not.toContain('tutto-precache-ancient');
    });
  });
});

describe('service worker activate', () => {
  it('retains the previous cache generation so a claimed old tab keeps its chunks', async () => {
    // skipWaiting + clients.claim hand this worker control of tabs still
    // running the PREVIOUS build. Deleting every other cache took their
    // chunks with it, and the new worker does not serve URLs outside its own
    // manifest — so their lazy imports 404ed against a server that no longer
    // has those files.
    await loadSw();
    cacheStorage.stores.set('tutto-precache-ancient', new Map());
    cacheStorage.stores.set('tutto-precache-previous', new Map([
      [`${ORIGIN}/assets/index-old999.js`, makeResponse('old chunk')],
    ]));
    const current = await runInstall();

    await runActivate();

    const remaining = await cacheStorage.keys();
    expect(remaining).toContain(current);
    expect(remaining).toContain('tutto-precache-previous');
    expect(remaining).not.toContain('tutto-precache-ancient');
    expect(self.clients.claim).toHaveBeenCalled();
  });

  it('retains the build that was running, not a newer one that never took over', async () => {
    const build = tag => DEFAULT_MANIFEST.map(entry => ({ ...entry, url: entry.url.replace('aaa111', tag) }));
    fetchMock.mockImplementation(async url => makeResponse(String(url)));
    const storage = makeCacheStorage();
    await loadSw({ manifest: build('running1'), storage });
    await runInstall();
    await runActivate();
    const running = [...storage.stores.keys()];
    expect(running).toHaveLength(1);

    // Installed and left waiting, then replaced by the next deploy.
    await loadSw({ manifest: build('waiting2'), storage });
    await runInstall();
    await loadSw({ manifest: build('current3'), storage });
    await runInstall();
    await runActivate();

    expect(storage.stores.size).toBe(2);
    expect([...storage.stores.keys()]).toContain(running[0]);
    const assets = [...storage.stores.values()].flatMap(store => [...store.keys()]);
    expect(assets).toContain(`${ORIGIN}/assets/index-running1.js`);
    expect(assets).not.toContain(`${ORIGIN}/assets/index-waiting2.js`);
  });

  describe('after the build that ran last', () => {
    const build = tag => DEFAULT_MANIFEST.map(entry => ({ ...entry, url: entry.url.replace('aaa111', tag) }));
    const deploy = async (tag, storage) => {
      await loadSw({ manifest: build(tag), storage });
      await runInstall();
      await runActivate();
    };
    const holds = (storage, tag) => [...storage.stores.values()]
      .some(store => store.has(`${ORIGIN}/assets/index-${tag}.js`));

    beforeEach(() => { fetchMock.mockImplementation(async url => makeResponse(String(url))); });

    it('keeps it even if it had no quota left to record that it ran', async () => {
      const storage = makeCacheStorage();
      await deploy('first1', storage);
      const open = storage.open;
      storage.open = async name => {
        const cache = await open(name);
        return { ...cache, put: async (url, response) => {
          if (String(url).includes('__tutto-activated')) throw new Error('QuotaExceededError');
          return cache.put(url, response);
        } };
      };
      await deploy('second2', storage);
      storage.open = open;
      await deploy('third3', storage);

      expect(holds(storage, 'second2')).toBe(true);
      expect(holds(storage, 'first1')).toBe(false);
    });

    it('keeps it when a rollback brought an older cache back', async () => {
      const storage = makeCacheStorage();
      await deploy('first1', storage);
      await deploy('second2', storage);
      await deploy('first1', storage);
      await deploy('third3', storage);

      expect(holds(storage, 'first1')).toBe(true);
      expect(holds(storage, 'second2')).toBe(false);
    });
  });

  // caches.keys() answers for the whole ORIGIN, not just this worker. Anything
  // else that ever opened a cache here — an earlier worker generation under a
  // different naming scheme, a devtools experiment, another app on a shared
  // host — used to count as a retained generation, spending the single
  // retained slot on a cache whose contents this worker can never serve and
  // evicting the real previous build in the process.
  it('ignores caches that are not its own when picking what to retain', async () => {
    await loadSw();
    cacheStorage.stores.set('tutto-precache-previous', new Map([
      [`${ORIGIN}/assets/index-old999.js`, makeResponse('old chunk')],
    ]));
    // Created last, so insertion order puts it where the retained slice looks.
    cacheStorage.stores.set('some-other-apps-cache', new Map());
    const current = await runInstall();

    await runActivate();

    const remaining = await cacheStorage.keys();
    expect(remaining).toContain(current);
    expect(remaining, 'the real previous generation must survive').toContain('tutto-precache-previous');
    // A cache this worker did not create is not this worker's to delete
    // either — it belongs to whatever else is on the origin.
    expect(remaining).toContain('some-other-apps-cache');
  });

  it('serves a previous build asset out of the retained cache', async () => {
    await loadSw();
    cacheStorage.stores.set('tutto-precache-previous', new Map([
      [`${ORIGIN}/assets/index-old999.js`, makeResponse('old chunk')],
    ]));
    await runInstall();
    await runActivate();

    const { handled, response } = await runFetch(makeRequest(`${ORIGIN}/assets/index-old999.js`));

    expect(handled).toBe(true);
    expect(response.body).toBe('old chunk');
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: `${ORIGIN}/assets/index-old999.js` }),
    );
  });

  it('goes to the network for an asset path no cache holds', async () => {
    await loadSw();
    await runInstall();
    await runActivate();

    const { handled, response } = await runFetch(makeRequest(`${ORIGIN}/assets/index-new777.js`));

    expect(handled).toBe(true);
    expect(response.body).toBe(`network:${ORIGIN}/assets/index-new777.js`);
  });

  // Which directories the cross-generation fallback above is allowed to cover
  // is decided by ASSET_PREFIXES, and only a `null`-revision entry may
  // contribute one: a null revision is the manifest saying the filename
  // already encodes the content, which is the whole reason an old
  // generation's copy is safe to serve unchanged. Every fixture in this file
  // happens to contain an `assets/*.js` with `revision: null`, so dropping
  // that filter entirely still produced ['/assets/'] and left all 35 tests
  // green.
  describe('only hashed build output counts as an asset directory', () => {
    /** A build that ships hashed chunks and stable-named icons — the real shape. */
    const MIXED_MANIFEST = [
      { url: 'index.html', revision: 'r1' },
      { url: 'assets/index-aaa111.js', revision: null },
      { url: 'icons/icon-512.png', revision: 'icon-hash' },
    ];

    it('does not make a revisioned entry\'s directory one', async () => {
      // The icons keep their URL across builds while their bytes change (a
      // real revision string, not null — see MANIFEST_REVISIONS), so /icons/
      // carries none of that guarantee. Derived from every precache entry
      // instead of the null-revision ones, it would put the whole directory
      // under the asset handler, which answers from a RETAINED OLD generation
      // ahead of the network — and an icon this deploy replaced would keep
      // serving its previous bytes for as long as that generation lives.
      await loadSw({ manifest: MIXED_MANIFEST });
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [`${ORIGIN}/icons/icon-192.png`, makeResponse('previous build icon')],
      ]));
      await runInstall();
      await runActivate();

      const icon = await runFetch(makeRequest(`${ORIGIN}/icons/icon-192.png`));
      expect(icon.handled, 'a stable-named URL must not be answered out of an old generation').toBe(false);

      // The oracle: the hashed output directory of the SAME manifest still is
      // a prefix, so the assertion above is about the revision, not about the
      // fallback having stopped working.
      const chunk = await runFetch(makeRequest(`${ORIGIN}/assets/index-old999.js`));
      expect(chunk.handled).toBe(true);
    });

    it('ends up with none at all when every entry carries a revision', async () => {
      // The degenerate end of deriving them: no null-revision entry means no
      // prefix, isBuildAsset answers false for everything, and a tab still
      // running the PREVIOUS build asks the network for a hashed chunk this
      // deploy removed — exactly the failure RETAINED_CACHE_GENERATIONS keeps
      // the old generation around to absorb. It fails silently, because a
      // worker with no prefixes looks identical to one whose prefixes simply
      // did not match.
      //
      // Deliberately left unguarded in sw.js: the only manifest that reaches
      // this state has no hashed build output in it at all — no entry chunk,
      // so no app — and any guard would have to name a fallback directory,
      // which is the one thing deriving the prefixes exists to avoid. A
      // hardcoded '/assets/' that outlived a change to Vite's assetsDir would
      // be worse than empty: it would answer live paths out of a stale cache.
      await loadSw({
        manifest: [
          { url: 'index.html', revision: 'r1' },
          { url: 'manifest.webmanifest', revision: 'r2' },
          { url: 'icons/icon-512.png', revision: 'icon-hash' },
        ],
      });
      cacheStorage.stores.set('tutto-precache-previous', new Map([
        [`${ORIGIN}/assets/index-old999.js`, makeResponse('previous build chunk')],
        [`${ORIGIN}/icons/icon-192.png`, makeResponse('previous build icon')],
      ]));
      await runInstall();
      await runActivate();

      // The documented cost: the old build's own chunk is left to a network
      // that no longer serves it.
      const chunk = await runFetch(makeRequest(`${ORIGIN}/assets/index-old999.js`));
      expect(chunk.handled, 'no prefix can match, so nothing claims it').toBe(false);

      // And the revisioned directory does NOT step in to fill the gap.
      const icon = await runFetch(makeRequest(`${ORIGIN}/icons/icon-192.png`));
      expect(icon.handled, 'an empty prefix list, not a list of the wrong directories').toBe(false);

      // Still a working worker: what this manifest does list is served.
      const precached = await runFetch(makeRequest(`${ORIGIN}/icons/icon-512.png`));
      expect(precached.handled).toBe(true);
    });
  });

  it('repairs a precache hole left by a partially failed install', async () => {
    // A lazy chunk is not needed at startup. Its first successful fetch
    // should repair the installed generation for the next offline game.
    const missing = `${ORIGIN}/assets/stats-bbb222.js`;
    fetchMock = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === missing) throw new Error('flaky network');
      return makeResponse(`network:${url}`);
    });
    await loadSw({ manifest: [...DEFAULT_MANIFEST, { url: 'assets/stats-bbb222.js', revision: null }] });
    const cacheKey = await runInstall();
    expect(await (await cacheStorage.open(cacheKey)).match(missing)).toBeUndefined();

    // Back online: the asset is fetched and must now be WRITTEN BACK.
    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      return makeResponse(`network:${url}`);
    });
    const { handled, response } = await runFetch(makeRequest(missing));
    expect(handled).toBe(true);
    expect(response.body).toBe(`network:${missing}`);

    // The repair is what makes the NEXT offline start work.
    const stored = await (await cacheStorage.open(cacheKey)).match(missing);
    expect(stored, 'the recovered asset was not written back into the precache').toBeDefined();
  });

  it('still delivers the asset when the repair write itself fails', async () => {
    // The repair must never cost the delivery it rides on. Awaiting the put
    // inside respondWith would reject the whole response when the put rejects
    // — QuotaExceededError on a full device — failing an asset whose fetch had
    // actually succeeded, which is strictly worse than the hole being repaired.
    const missing = `${ORIGIN}/assets/stats-bbb222.js`;
    fetchMock = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === missing) throw new Error('flaky network');
      return makeResponse(`network:${url}`);
    });
    await loadSw({ manifest: [...DEFAULT_MANIFEST, { url: 'assets/stats-bbb222.js', revision: null }] });
    await runInstall();

    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      return makeResponse(`network:${url}`);
    });
    // Every put now rejects, as a device out of storage would.
    const openSpy = vi.spyOn(cacheStorage, 'open').mockImplementation(async () => ({
      put: async () => { throw new Error('QuotaExceededError'); },
      match: async () => undefined,
    }));

    const { handled, response } = await runFetch(makeRequest(missing));

    expect(handled).toBe(true);
    expect(response.body, 'a failed cache write must not fail the response').toBe(`network:${missing}`);
    openSpy.mockRestore();
  });

  it('does not cache a failed response, nor an asset outside this build', async () => {
    // A 502 or an old build's chunk must not be written into the current
    // generation — that would turn a transient error into a cached one, and
    // pollute a generation whose name claims to describe this manifest.
    fetchMock = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('stats-bbb222.js')) return makeResponse('gateway error', { ok: false });
      return makeResponse(`network:${url}`);
    });
    await loadSw({ manifest: [...DEFAULT_MANIFEST, { url: 'assets/stats-bbb222.js', revision: null }] });
    const cacheKey = await runInstall();
    const store = await cacheStorage.open(cacheKey);

    await runFetch(makeRequest(`${ORIGIN}/assets/stats-bbb222.js`));
    expect(await store.match(`${ORIGIN}/assets/stats-bbb222.js`)).toBeUndefined();

    await runFetch(makeRequest(`${ORIGIN}/assets/index-old999.js`));
    expect(await store.match(`${ORIGIN}/assets/index-old999.js`)).toBeUndefined();
  });
});

describe('service worker fetch', () => {
  it('serves a precached asset from the cache', async () => {
    await loadSw();
    await runInstall();

    const { handled, response } = await runFetch(makeRequest(`${ORIGIN}/assets/index-aaa111.js`));

    expect(handled).toBe(true);
    expect(response.body).toBe('network:https://tutto.example/assets/index-aaa111.js');
  });

  it('leaves the API alone entirely — no cache, no interception', async () => {
    // The cross-generation asset lookup must never widen into a cache-first
    // read of live data.
    await loadSw();
    await runInstall();
    await runActivate();

    expect((await runFetch(makeRequest(`${ORIGIN}/api/stats/global`))).handled).toBe(false);
    expect((await runFetch(makeRequest(`${ORIGIN}/socket.io/?EIO=4`))).handled).toBe(false);
  });

  it('ignores non-GET requests', async () => {
    await loadSw();
    await runInstall();

    const { handled } = await runFetch(
      makeRequest(`${ORIGIN}/api/log/client-error`, { method: 'POST' }),
    );

    expect(handled).toBe(false);
  });

  it('serves new network HTML without replacing the installed generation offline', async () => {
    await loadSw();
    const cacheName = await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('fresh shell'));

    const { handled, response } = await runFetch(
      makeRequest(`${ORIGIN}/?room=ABC`, { mode: 'navigate' }),
    );

    expect(handled).toBe(true);
    expect(response.body).toBe('fresh shell');
    const installedShell = 'network:https://tutto.example/index.html';
    expect(cacheStorage.stores.get(cacheName).get(SHELL).body).toBe(installedShell);
    fetchMock.mockRejectedValue(new Error('offline before next worker installed'));
    const offline = await runFetch(makeRequest(`${ORIGIN}/?room=ABC`, { mode: 'navigate' }));
    expect(offline.response.body).toBe(installedShell);
    const installedAsset = `${ORIGIN}/assets/index-aaa111.js`;
    expect((await runFetch(makeRequest(installedAsset))).response.body).toBe(`network:${installedAsset}`);
  });

  it('does not overwrite the app shell with a same-origin response that is not a document', async () => {
    // Every mode:'navigate' request reaches handleNavigation before the
    // origin/asset filtering below it, and the shell is whatever came back.
    // So opening /api/health — the endpoint the README documents — in the
    // browser that has Tutto installed replaced the cached shell with JSON,
    // and the next offline start rendered it. Same for /manifest.webmanifest,
    // /favicon.png, or any /assets/... URL opened in a tab.
    await loadSw();
    const cacheName = await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('{"status":"ok"}', { contentType: 'application/json' }));

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/api/health`, { mode: 'navigate' }),
    );

    expect(response.body, 'the caller still gets what it asked for').toBe('{"status":"ok"}');
    expect(cacheStorage.stores.get(cacheName).get(SHELL).body, 'the shell is untouched').toBe('network:https://tutto.example/index.html');
  });

  it('still delivers the fresh shell when the cache write fails', async () => {
    // The asset branch was hardened against exactly this; the navigation
    // branch was not. Awaiting the put inside the try means a rejecting write
    // — QuotaExceededError on a full device — falls through to the cached
    // shell, so a phone with no storage left serves the OLD build on every
    // start while perfectly online, and never self-heals.
    await loadSw();
    await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('newer build'));
    const openSpy = vi.spyOn(cacheStorage, 'open').mockImplementation(async () => ({
      put: async () => { throw new Error('QuotaExceededError'); },
      match: async () => makeResponse('older build'),
    }));

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/`, { mode: 'navigate' }),
    );

    expect(response.body, 'a failed cache write must not cost the fresh shell').toBe('newer build');
    openSpy.mockRestore();
  });

  it('falls back to the cached shell when the network fails', async () => {
    await loadSw();
    await runInstall();
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/?room=ABC`, { mode: 'navigate' }),
    );

    expect(response.body).toBe('network:https://tutto.example/index.html');
  });

  it('falls back to the cached shell when the server answers with an error', async () => {
    // Behind the documented reverse proxy, a restarting Node container makes
    // the proxy answer 502 well inside the network timeout — so this never
    // reaches the offline path, and the installed PWA showed the proxy's error
    // page instead of the app it already has cached.
    await loadSw();
    await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('proxy 502', { ok: false }));

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/?room=ABC`, { mode: 'navigate' }),
    );

    expect(response.body).toBe('network:https://tutto.example/index.html');
  });

  it('hands an opaque redirect back untouched instead of serving the shell', async () => {
    // A navigation is fetched with redirect mode 'manual', so a 30x surfaces
    // here as an opaqueredirect — status 0, ok false — that the browser follows
    // itself. Treating "not ok" as "server error" swallowed it and answered
    // index.html under the ORIGINAL url, breaking every deployment that
    // redirects: auth gateways, canonical host, trailing-slash normalisation.
    await loadSw();
    const cacheName = await runInstall();
    fetchMock.mockResolvedValueOnce(makeOpaqueRedirect());

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/?room=ABC`, { mode: 'navigate' }),
    );

    expect(response.type).toBe('opaqueredirect');
    // Not the cached shell, and the redirect did not replace it either.
    expect(response.body).toBeNull();
    expect(cacheStorage.stores.get(cacheName).get(SHELL).body)
      .toBe('network:https://tutto.example/index.html');
  });

  it('does not cache the server error it fell back from', async () => {
    await loadSw();
    const cacheName = await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('proxy 502', { ok: false }));

    await runFetch(makeRequest(`${ORIGIN}/`, { mode: 'navigate' }));

    expect(cacheStorage.stores.get(cacheName).get(SHELL).body)
      .toBe('network:https://tutto.example/index.html');
  });

  it('returns the server error itself when no shell is cached', async () => {
    // Nothing better to offer, and the real status beats a synthetic network
    // error for anyone reading the browser's own diagnostics.
    await loadSw({ manifest: [{ url: 'assets/index-aaa111.js', revision: null }] });
    await runInstall();
    fetchMock.mockResolvedValueOnce(makeResponse('proxy 502', { ok: false }));

    const { response } = await runFetch(makeRequest(`${ORIGIN}/`, { mode: 'navigate' }));

    expect(response.body).toBe('proxy 502');
    expect(response.ok).toBe(false);
  });

  it('serves the CURRENT shell offline, not the retained previous generation', async () => {
    // index.html keeps the same URL every build, so it exists in the retained
    // old cache too — and caches.match searches generations oldest-first. The
    // fallback must prefer this worker's own cache, or an offline start boots
    // the previous build even though the current one is fully cached.
    await loadSw();
    cacheStorage.stores.set('tutto-precache-previous', new Map([
      [SHELL, makeResponse('previous build shell')],
    ]));
    await runInstall();
    await runActivate();
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    const { response } = await runFetch(
      makeRequest(`${ORIGIN}/`, { mode: 'navigate' }),
    );

    expect(response.body).toBe('network:https://tutto.example/index.html');
  });

  it('serves a same-URL precached asset from the current generation, not the old one', async () => {
    // Same trap for root-level precache entries (manifest.webmanifest, icons):
    // identical URL across builds, so the oldest cache used to win.
    await loadSw();
    cacheStorage.stores.set('tutto-precache-previous', new Map([
      [`${ORIGIN}/manifest.webmanifest`, makeResponse('previous manifest')],
    ]));
    await runInstall();
    await runActivate();

    const { response } = await runFetch(makeRequest(`${ORIGIN}/manifest.webmanifest`));

    expect(response.body).toBe('network:https://tutto.example/manifest.webmanifest');
  });

  it('aborts the navigation request it gave up on instead of leaving it running', async () => {
    // Without an AbortController the timeout only stopped WAITING: the request
    // stayed in flight, competing with the cached response for the same
    // dead connection this exists to route around.
    vi.useFakeTimers();
    await loadSw();
    await runInstall();

    let capturedSignal;
    fetchMock.mockImplementationOnce((_input, init) => {
      capturedSignal = init?.signal;
      return new Promise(() => {}); // never settles
    });

    const event = makeEvent(makeRequest(`${ORIGIN}/`, { mode: 'navigate' }));
    listeners.fetch(event);
    await vi.advanceTimersByTimeAsync(3000);
    await event.responses[0];

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal.aborted).toBe(true);
  });
});
