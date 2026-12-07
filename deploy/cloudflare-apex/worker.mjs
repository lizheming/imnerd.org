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
  async fetch(request, env) {
    const publicUrl = new URL(request.url);
    if (publicUrl.hostname !== publicHostname && publicUrl.hostname !== env?.PREVIEW_HOSTNAME) {
      return uncachedResponse('Not found', 404);
    }
    if (publicUrl.protocol === 'http:') {
      publicUrl.protocol = 'https:';
      return Response.redirect(publicUrl, 308);
    }

    // Set the path separately so a request path beginning with // cannot change the upstream host.
    const upstreamUrl = new URL(upstreamOrigin);
    upstreamUrl.pathname = publicUrl.pathname;
    upstreamUrl.search = publicUrl.search;

    const upstreamHeaders = new Headers(request.headers);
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
      response.headers.delete('cdn-cache-control');
      response.headers.delete('cloudflare-cdn-cache-control');
      response.headers.delete('surrogate-control');
    }
    return response;
  },
};
