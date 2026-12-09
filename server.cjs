const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Serve only public UI assets, never SQL, source archives or credentials.
const files = {
  '/verify.html': ['verify.html', 'text/html; charset=utf-8'],
  '/verification.js': ['verification.js', 'text/javascript; charset=utf-8'],
  '/verification.css': ['verification.css', 'text/css; charset=utf-8'],
  '/certificates.js': ['certificates.js','text/javascript; charset=utf-8'],
  '/vendor/qrcode.js': ['vendor/qrcode.js','text/javascript; charset=utf-8'],
  '/reset.html': ['reset.html', 'text/html; charset=utf-8'],
  '/reset.js': ['reset.js', 'text/javascript; charset=utf-8'],
  '/logo.jpeg': ['logo.jpeg', 'image/jpeg'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/modern-admin.js': ['modern-admin.js','text/javascript; charset=utf-8'],
  '/modern-admin.css': ['modern-admin.css','text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};
function createServer() {
  return http.createServer((req, res) => {
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    let pathname;
    let requestUrl;
    try { requestUrl = new URL(req.url, 'http://localhost'); pathname = requestUrl.pathname; }
    catch { res.writeHead(400).end(); return; }
    if (pathname === '/catalog-image') {
      serveCatalogImage(req, res, requestUrl).catch(() => {
        if (!res.headersSent) res.writeHead(502, { 'Cache-Control': 'no-store' });
        res.end();
      });
      return;
    }
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end(req.method === 'HEAD' ? undefined : 'ok');
      return;
    }
    const asset = Object.hasOwn(files, pathname) ? files[pathname] : null;
    if (!asset) { res.writeHead(404).end(); return; }
    fs.readFile(path.join(__dirname, asset[0]), (error, data) => {
      if (error) { res.writeHead(500).end('Unable to load website'); return; }
      res.writeHead(200, {
        'Content-Type': asset[1],
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });
}

const catalogImageHosts = new Set(['animekingdom.in', 'www.animekingdom.in']);
const catalogStorageHost = 'iuftepknrbankwkfdbuc.supabase.co';
const catalogImageTypes = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const catalogImageLimit = 12 * 1024 * 1024;

async function serveCatalogImage(req, res, requestUrl) {
  let raw = requestUrl.searchParams.get('url');
  const encoded = requestUrl.searchParams.get('src');
  if (!raw && encoded && /^[A-Za-z0-9_-]{1,4096}$/.test(encoded)) {
    try {
      const bytes = Buffer.from(encoded, 'base64url');
      if (bytes.toString('base64url') === encoded) raw = bytes.toString('utf8');
    } catch { /* Invalid encoded image URL. */ }
  }
  if (!raw) { res.writeHead(400, { 'Cache-Control': 'no-store' }).end(); return; }
  let target;
  try { target = new URL(raw); } catch { res.writeHead(400, { 'Cache-Control': 'no-store' }).end(); return; }
  if (!isAllowedCatalogImage(target)) { res.writeHead(403, { 'Cache-Control': 'no-store' }).end(); return; }

  let upstream;
  try {
    upstream = await fetch(target, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      await upstream.body?.cancel();
      if (!location) { res.writeHead(502, { 'Cache-Control': 'no-store' }).end(); return; }
      target = new URL(location, target);
      if (!isAllowedCatalogImage(target)) { res.writeHead(403, { 'Cache-Control': 'no-store' }).end(); return; }
      upstream = await fetch(target, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
    }
  } catch { res.writeHead(502, { 'Cache-Control': 'no-store' }).end(); return; }

  const type = (upstream.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  const declaredSize = Number(upstream.headers.get('content-length'));
  if (!upstream.ok || !catalogImageTypes.has(type) || (Number.isFinite(declaredSize) && declaredSize > catalogImageLimit)) {
    await upstream.body?.cancel();
    res.writeHead(upstream.ok ? 415 : 502, { 'Cache-Control': 'no-store' }).end();
    return;
  }
  let image;
  try { image = await readLimitedImage(upstream, catalogImageLimit); }
  catch (error) {
    res.writeHead(error.code === 'TOO_LARGE' ? 413 : 502, { 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (!image.length) { res.writeHead(502, { 'Cache-Control': 'no-store' }).end(); return; }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': image.length,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(req.method === 'HEAD' ? undefined : image);
}

async function readLimitedImage(response, limit) {
  if (!response.body) throw new Error('Empty image response');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        const error = new Error('Image is too large');
        error.code = 'TOO_LARGE';
        throw error;
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

function isAllowedCatalogImage(url) {
  const host = url.hostname.toLowerCase();
  const allowedHost = catalogImageHosts.has(host) || host === catalogStorageHost;
  const allowedStoragePath = host !== catalogStorageHost || /^\/storage\/v1\/object\/public\/ak-product-images\/[^/]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(url.pathname);
  return url.protocol === 'https:' && !url.username && !url.password &&
    (!url.port || url.port === '443') && allowedHost && allowedStoragePath &&
    /\.(?:avif|gif|jpe?g|png|webp)$/i.test(url.pathname);
}
if (require.main === module) {
  const port = process.env.PORT || 3000;
  createServer().listen(/^\d+$/.test(String(port)) ? Number(port) : port, '0.0.0.0', () => {
    console.log('Admin website listening on hosting port ' + port);
  });
}
module.exports = { createServer };
