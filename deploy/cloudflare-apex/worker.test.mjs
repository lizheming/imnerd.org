import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

const host = 'https://imnerd.org';
const cacheHeader = 'X-Imnerd-Edge-Cache';

function setup(t, origin = () => new Response('<html>public</html>', {
  headers: {'content-type': 'text/html; charset=utf-8', vary: 'Accept-Encoding'},
})) {
  const entries = new Map();
  const upstream = [];
  const wait = [];
  const cache = {
    match: async request => entries.get(request.url)?.clone(),
    put: async (request, response) => {
      assert.equal(request.method, 'GET');
      entries.set(request.url, response);
    },
  };
  const previous = globalThis.caches;
  globalThis.caches = {default: cache};
  t.after(() => { globalThis.caches = previous; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    upstream.push({url: new URL(url), options});
    return origin(url, options);
  });
  const send = async (path, init, originUrl = host, env) => {
    const response = await worker.fetch(new Request(originUrl + path, init), env, {
      waitUntil: work => wait.push(work),
    });
    await Promise.all(wait.splice(0));
    return response;
  };
  return {send, entries, upstream, cache};
}

test('anonymous home, pagination and article GETs hit separate 120-second edge keys', async t => {
  const {send, entries, upstream} = setup(t);
  for (const path of ['/', '/?page=2', '/?page=3', '/a.html', '/post/a.html']) {
    const cold = await send(path);
    assert.equal(cold.headers.get(cacheHeader), 'MISS');
    assert.equal(cold.headers.get('cache-control'), 'no-cache');
    assert.equal(await cold.text(), '<html>public</html>');
    const warm = await send(path);
    assert.equal(warm.headers.get(cacheHeader), 'HIT');
    assert.equal(await warm.text(), '<html>public</html>');
  }
  assert.equal(upstream.length, 5);
  assert.equal(entries.size, 5);
  for (const entry of entries.values()) {
    assert.equal(entry.headers.get('cache-control'), 'public, max-age=120');
  }
  const head = await send('/a.html', {method: 'HEAD'});
  assert.equal(head.headers.get(cacheHeader), 'HIT');
  assert.equal(await head.text(), '');
  assert.equal(upstream.length, 5);
});

test('authenticated, preview, refresh and non-page requests bypass even a warmed cache', async t => {
  const {send, upstream, entries} = setup(t);
  await send('/');
  await send('/a.html');
  for (const [path, init] of [
    ['/', {headers: {Cookie: 'session=present'}}],
    ['/a.html', {headers: {Authorization: 'Bearer synthetic'}}],
    ['/', {headers: {'CF-Access-Jwt-Assertion': 'synthetic'}}],
    ['/', {headers: {'X-Weeny-User': 'synthetic'}}],
    ['/a.html', {headers: {Range: 'bytes=0-1'}}],
    ['/', {headers: {'If-None-Match': 'synthetic'}}],
    ['/', {headers: {'Cache-Control': 'max-age=0'}}],
    ['/', {headers: {Accept: 'application/json'}}],
    ['/?page=2&preview=1'], ['/a.html?preview=1'], ['/?s=keyword'],
    ['/admin'], ['/admin/login.html'], ['/api/comment'], ['/mcp'], ['/oauth/authorize'],
    ['/.well-known/openid-configuration'], ['/rss.xml'], ['/douban.html'],
    ['/blog-stats.html'], ['/page/a.html'], ['/foo%2Fbar.html'],
    ['/a.html', {method: 'POST', body: 'test'}],
  ]) {
    const prior = upstream.length;
    assert.equal((await send(path, init)).headers.get(cacheHeader), 'BYPASS');
    assert.equal(upstream.length, prior + 1);
  }
  assert.equal(entries.size, 2);
  assert.equal((await send('/', undefined, 'https://preview.test', {PREVIEW_HOSTNAME: 'preview.test'})).headers.get(cacheHeader), 'BYPASS');
});

test('copies only safe 200 HTML; cookies, errors, private and varying responses never enter cache', async t => {
  const cases = [
    [200, {'content-type': 'application/json'}],
    [200, {'set-cookie': 'session=synthetic'}],
    [200, {'cache-control': 'max-age=120, private'}],
    [200, {'cache-control': 'no-store'}],
    [200, {'cdn-cache-control': 'no-cache'}],
    [200, {'cloudflare-cdn-cache-control': 's-maxage="0"'}],
    [200, {vary: 'Accept-Language'}],
    [200, {vary: '*'}],
    [301, {location: 'https://blog.imnerd.org/redirected.html'}],
    [404, {}],
    [502, {}],
  ];
  let index = 0;
  const {send, entries, upstream} = setup(t, () => {
    const [status, headers] = cases[index];
    return new Response('response', {status, headers: {'content-type': 'text/html', ...headers}});
  });
  for (; index < cases.length; index++) {
    const path = `/case-${index}.html`;
    const response = await send(path);
    assert.equal(response.status, cases[index][0]);
    assert.equal(response.headers.get(cacheHeader), 'BYPASS');
    if (response.status === 301) assert.equal(response.headers.get('location'), host + '/redirected.html');
    await send(path);
  }
  assert.equal(entries.size, 0);
  assert.equal(upstream.length, cases.length * 2);
});

test('cache lookup and write failures do not break the origin response', async t => {
  const {send, cache, upstream} = setup(t);
  cache.match = async () => { throw new Error('unavailable'); };
  cache.put = async () => { throw new Error('unavailable'); };
  const response = await send('/');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>public</html>');
  assert.equal(upstream.length, 1);
});
