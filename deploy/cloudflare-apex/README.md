# imnerd.org Cloudflare Worker

The existing Worker forwards imnerd.org to the Weeny origin. It stores anonymous
HTML for 120 seconds at the Cloudflare edge on the homepage (including
`?page=N`) and ordinary article URLs. Requests with credentials, range or
conditional requests, preview/other query strings, admin/API routes, RSS,
and the live Douban and statistics pages bypass it. Only 200 HTML responses
that allow shared storage and do not set cookies are stored. The browser
continues to revalidate instead of caching the HTML locally for 120 seconds.

Run the cache tests from the repo root:

```sh
node --test deploy/cloudflare-apex/worker.test.mjs
```

From an authenticated Cloudflare account with access to the existing Worker:

```sh
cd deploy/cloudflare-apex
npx wrangler deploy --dry-run
npx wrangler deploy
```

After deployment, use two anonymous GETs to check the same URL from the same
Cloudflare location. The second should show `X-Imnerd-Edge-Cache: HIT`. Then
repeat with a harmless cookie and verify it shows `BYPASS`. Cloudflare's
`CF-Cache-Status` header may still show `DYNAMIC` for a Worker response.

```sh
curl -sS -D - -o /dev/null https://imnerd.org/
curl -sS -D - -o /dev/null https://imnerd.org/
curl -sS -D - -o /dev/null -H 'Cookie: cache-check=1' https://imnerd.org/
```

Roll back by activating the previous Worker version in the Cloudflare dashboard.
