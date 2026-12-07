'use strict';

const { createReadStream } = require('node:fs');
const { realpath, stat } = require('node:fs/promises');
const path = require('node:path');

const installedApps = new WeakSet();
const root = path.resolve(__dirname, '../static');
const directories = new Set([
  'assets', 'dash', 'lab', 'photo', 'ppt', 'slide', 'static', 'usr', 'web_needs', 'wp-content',
]);
const reservedRoutes = /^(?:admin|api|mcp|oauth|rss|theme|themes|uploads)(?:\.|$)/i;
const extensions = new Set([
  '.css', '.eot', '.gif', '.html', '.ico', '.jpeg', '.jpg', '.js', '.json', '.map', '.mp3',
  '.otf', '.pdf', '.png', '.ppt', '.psd', '.rar', '.svg', '.swf', '.tgz', '.ttf', '.ttml',
  '.txt', '.webapp', '.webp', '.woff', '.woff2', '.xml', '.zip',
]);

async function sendAsset(ctx, segments) {
  const extension = path.extname(segments.at(-1)).toLowerCase();
  const type = extension || '.html';
  if (!extensions.has(type)) return false;

  const asset = extension
    ? path.join(root, ...segments)
    : path.join(root, ...segments, 'index.html');
  try {
    const filename = await realpath(asset);
    if (!filename.startsWith(root + path.sep)) return false;
    const info = await stat(filename);
    if (!info.isFile()) return false;

    ctx.status = 200;
    ctx.type = type;
    ctx.lastModified = info.mtime;
    ctx.length = info.size;
    ctx.set('X-Content-Type-Options', 'nosniff');
    if (ctx.fresh) {
      ctx.status = 304;
    } else if (ctx.method === 'GET') {
      ctx.body = createReadStream(filename);
    }
    return true;
  } catch (error) {
    if (['ENOENT', 'ENAMETOOLONG', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function serveLegacyStatic(ctx, next) {
  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') return next();
  if (ctx.path === '/index.xml') {
    ctx.redirect('/rss.xml');
    ctx.status = 301;
    return;
  }

  let segments;
  try {
    segments = ctx.path.replace(/\/$/, '').split('/').slice(1).map(segment => decodeURIComponent(segment));
  } catch {
    return next();
  }
  if (!segments.length ||
      segments.some(segment => !segment || segment.startsWith('.') || /[\\/\0]/.test(segment))) {
    return next();
  }

  if (segments[0] === 'static' && segments.length > 1 && await sendAsset(ctx, segments.slice(1))) {
    return;
  }
  const rootFile = segments.length === 1 && path.extname(segments[0]) && !reservedRoutes.test(segments[0]);
  if ((directories.has(segments[0]) || rootFile) &&
      await sendAsset(ctx, segments)) {
    return;
  }
  return next();
}

module.exports = function installLegacyStatic(app) {
  if (!app || installedApps.has(app)) return;
  installedApps.add(app);
  // Project configuration loads before Firekylin registers its own static middleware.
  app.use(serveLegacyStatic);
};
