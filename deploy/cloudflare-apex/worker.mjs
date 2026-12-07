const publicHostname = 'imnerd.org';
const upstreamOrigin = 'https://blog.imnerd.org';
const siteHostnames = new Set([
  publicHostname,
  new URL(upstreamOrigin).hostname,
  'imnerd-org-p9ve.onweeny.com',
  'imnerd-org-a1a8b9c8-6af.onweeny.com',
]);
const hopHeaders = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];

const edgeTtl = 120;
const edgeHeader = 'X-Imnerd-Edge-Cache';
const noSharedCache = /(?:^|,)\s*(?:(?:private|no-store|no-cache)\b|(?:s-maxage|max-age)\s*=\s*(?:"0+"|0+)\s*(?=,|$))/i;
const protectedPath = /^\/(?:admin|api|mcp|oauth|\.well-known|__weeny)(?:[/.]|$)/i;
const dynamicPages = new Set(['/douban.html', '/blog-stats.html']);

function pageCacheKey(request, url) {
  if (url.hostname !== publicHostname || !['GET', 'HEAD'].includes(request.method)) return null;
  for (const [name] of request.headers) {
    if (/^(?:cookie2?$|authorization$|proxy-authorization$|range$|if-|cf-access-|x-weeny-user$)/i.test(name)) {
      return null;
    }
  }
  if (noSharedCache.test(request.headers.get('cache-control') || '') ||
      /\bno-cache\b/i.test(request.headers.get('pragma') || '')) return null;
  const accept = request.headers.get('accept');
  if (accept && !accept.split(',').some(value =>
    /^\s*(?:text\/html|\*\/\*)(?:\s*;|\s*$)/i.test(value))) return null;

  if (url.pathname === '/') {
    // Firekylin uses ?page=N for the homepage archive. Keep each page separate;
    // leave preview, search and every other query (including combinations) alone.
    if (url.search && !/^\?page=[1-9]\d{0,5}$/.test(url.search)) return null;
  } else if (url.search || protectedPath.test(url.pathname) ||
      dynamicPages.has(url.pathname.toLowerCase()) || /^\/page\//i.test(url.pathname) ||
      /%(?:00|2f|5c)|\\/i.test(url.pathname) ||
      !/^\/(?:post\/)?[^/]+\.html$/i.test(url.pathname)) {
    return null;
  }
  const storageUrl = new URL(url);
  storageUrl.searchParams.set('__imnerd_edge_cache', 'v1');
  return new Request(storageUrl.href);
}

function isPublicHtml(response) {
  const headers = response.headers;
  return response.status === 200 &&
    /^text\/html(?:\s*;|$)/i.test(headers.get('content-type') || '') &&
    !headers.has('set-cookie') && !headers.has('www-authenticate') &&
    !headers.has('content-range') &&
    !/\bno-cache\b/i.test(headers.get('pragma') || '') &&
    !['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']
      .some(name => noSharedCache.test(headers.get(name) || '')) &&
    (headers.get('vary') || '').split(',').every(value => /^(?:accept-encoding)?$/i.test(value.trim()));
}

function stripSharedCacheDirectives(headers) {
  for (const name of ['cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']) headers.delete(name);
}

function browserResponse(response, status, method) {
  const result = new Response(method === 'HEAD' ? null : response.body, response);
  result.headers.set(edgeHeader, status);
  // Keep expiry at the edge, not in readers' browsers.
  result.headers.set('Cache-Control', 'no-cache');
  stripSharedCacheDirectives(result.headers);
  if (status === 'HIT') result.headers.delete('server-timing');
  return result;
}

function removeHopHeaders(headers) {
  const connectionHeaders = headers.get('connection')?.split(',') ?? [];
  for (const header of [...hopHeaders, ...connectionHeaders]) {
    const name = header.trim();
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) headers.delete(name);
  }
}

function uncachedResponse(message, status) {
  return new Response(message, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const publicUrl = new URL(request.url);
    if (publicUrl.hostname !== publicHostname && publicUrl.hostname !== env?.PREVIEW_HOSTNAME) {
      return uncachedResponse('Not found', 404);
    }
    if (publicUrl.protocol === 'http:') {
      publicUrl.protocol = 'https:';
      return Response.redirect(publicUrl, 308);
    }

    const cache = globalThis.caches?.default;
    const cacheKey = cache ? pageCacheKey(request, publicUrl) : null;
    if (cacheKey) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return browserResponse(cached, 'HIT', request.method);
      } catch {
        // A cache failure must not take the blog offline.
      }
    }

    // Set the path separately so a request path beginning with // cannot change the upstream host.
    const upstreamUrl = new URL(upstreamOrigin);
    upstreamUrl.pathname = publicUrl.pathname;
    upstreamUrl.search = publicUrl.search;

    const upstreamHeaders = new Headers(cacheKey
      ? { accept: 'text/html', 'accept-encoding': 'identity' }
      : request.headers);
    removeHopHeaders(upstreamHeaders);
    upstreamHeaders.delete('host');
    upstreamHeaders.delete('forwarded');
    upstreamHeaders.delete('x-forwarded-for');
    upstreamHeaders.delete('x-real-ip');
    upstreamHeaders.set('x-forwarded-host', publicUrl.host);
    upstreamHeaders.set('x-forwarded-proto', 'https');
    upstreamHeaders.set('x-forwarded-port', '443');
    const clientIp = request.headers.get('CF-Connecting-IP');
    if (clientIp) upstreamHeaders.set('x-forwarded-for', clientIp);

    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers: upstreamHeaders,
        body: request.body,
        duplex: 'half',
        redirect: 'manual',
        cache: 'no-store',
        cf: { cacheTtlByStatus: { '100-599': -1 } },
      });
    } catch {
      return uncachedResponse('Blog origin unavailable', 502);
    }

    const response = new Response(upstream.body, upstream);
    removeHopHeaders(response.headers);
    const location = response.headers.get('location');
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      let destination;
      try {
        destination = new URL(location, upstreamUrl);
      } catch {
        return uncachedResponse('Invalid redirect from blog origin', 502);
      }
      if ((destination.protocol === 'http:' || destination.protocol === 'https:') &&
          siteHostnames.has(destination.hostname)) {
        const rootDestination = new URL(publicUrl.origin);
        rootDestination.pathname = destination.pathname;
        rootDestination.search = destination.search;
        rootDestination.hash = destination.hash;
        destination = rootDestination;
        response.headers.set('location', destination.href);
      }
      if (destination.href === publicUrl.href) {
        return uncachedResponse('Redirect loop from blog origin', 502);
      }
    }

    if ((request.method !== 'GET' && request.method !== 'HEAD') ||
        /^\/(?:admin|api|mcp|oauth|\.well-known)(?:\/|$)/i.test(publicUrl.pathname) ||
        upstreamHeaders.has('cookie') || upstreamHeaders.has('authorization') ||
        response.headers.has('set-cookie')) {
      response.headers.set('Cache-Control', 'private, no-store');
      stripSharedCacheDirectives(response.headers);
    }
    if (cacheKey && request.method === 'GET' && isPublicHtml(response)) {
      const entry = response.clone();
      entry.headers.set('Cache-Control', `public, max-age=${edgeTtl}`);
      stripSharedCacheDirectives(entry.headers);
      if (ctx?.waitUntil) ctx.waitUntil(cache.put(cacheKey, entry).catch(() => {}));
      else await cache.put(cacheKey, entry).catch(() => {});
      return browserResponse(response, 'MISS', request.method);
    }
    response.headers.set(edgeHeader, 'BYPASS');
    return response;
  },
};
