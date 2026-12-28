#!/usr/bin/env node
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv } from 'node:process';

import { MarketStore } from './store.mjs';
import { renderPreview } from '../../../ArcBlog-theme/src/preview.mjs';
import { createContentFeed, fetchArcBlogSource, normalizeSource } from './content.mjs';
import { PaymentError, createTbaPaymentVerifier, normalizeTxHash, paymentConfigFromEnv, publicPaymentConfig } from './payment.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const DEFAULT_DATA_DIR = process.env.ARCBLOG_NETWORK_DATA_DIR || join(homedir(), '.arcblog', 'network');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.tgz': 'application/gzip',
  '.txt': 'text/plain; charset=utf-8',
};

function json(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload, null, 2));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function bytes(res, status, body, type, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': type, 'content-length': body.length, ...extraHeaders });
  res.end(body);
}

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

async function readBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error('request body too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const body = await readBody(req);
  if (!body.length) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    const error = new Error('request body is not valid JSON');
    error.statusCode = 400;
    throw error;
  }
}

function safeStatic(pathname) {
  const clean = pathname === '/' ? '/index.html' : pathname;
  const target = resolve(PUBLIC_DIR, `.${clean}`);
  if (!target.startsWith(`${resolve(PUBLIC_DIR)}/`) && target !== resolve(PUBLIC_DIR)) return null;
  return target;
}

function renderInstallPage(intent, intentUrl, installLink, arcblogUrl, paid = false, payment = null) {
  const theme = intent.theme;
  const command = `cd /path/to/ArcBlog && npm run themes:install -- --link '${installLink}' --activate --instance <your-instance>`;
  const paymentText = paid && payment?.txHash
    ? `<p>该订单已通过 ${escapeHtml(payment.network || '')} 链上 TBA 付款验证。交易：<code>${escapeHtml(payment.txHash)}</code>。</p>`
    : '<p>这是一个本地原型订单，没有发生真实付款。</p>';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安装 ${escapeHtml(theme.name)} · ArcBlog Network</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;max-width:760px;margin:60px auto;padding:0 24px;color:#132131;background:#f4f0e8}code,pre{background:#12263a;color:#eaf3ff;border-radius:10px}pre{padding:18px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}.card{background:#fff;border:1px solid #d8d2c6;border-radius:16px;padding:28px}a{color:#0b567b}.pill{display:inline-block;border:1px solid #d5b36b;border-radius:999px;padding:3px 10px;font-size:12px}</style></head>
<body><p><a href="/">← ArcBlog Network</a></p><div class="card">
<span class="pill">${paid ? 'paid install intent' : 'demo install intent'}</span><h1>安装 ${escapeHtml(theme.name)}</h1>
<p>主题 <code>${escapeHtml(theme.id)}@${escapeHtml(theme.version)}</code>；摘要 <code>${escapeHtml(theme.sha256)}</code>。</p>
${paymentText}<p>已生成安装意图，24 小时内有效。</p>
<p><a href="${escapeHtml(installLink)}">打开安装链接</a> · <a href="${escapeHtml(intentUrl)}">查看安装意图 JSON</a></p>
<p>当前原型的安装链接由 ArcBlog CLI 消费：</p><pre>${escapeHtml(command)}</pre>
<p>安装后先预览、再激活；ArcBlog 会再次校验包摘要和主题宿主版本。</p>
<p><a href="${escapeHtml(arcblogUrl)}">打开 ArcBlog →</a></p>
</div></body></html>`;
}

export function createMarketplace({
  dataDir = DEFAULT_DATA_DIR,
  seedDir = join(ROOT, '../../ArcBlog-theme/dist'),
  seedPrices = { login: 0, magazine: 29, newsroom: 19 },
  arcblogUrl = process.env.ARCBLOG_URL || 'http://arcblog.localhost:4939/',
  contentSources = [],
  contentCacheTtlMs = 30_000,
  adminToken = process.env.ARCBLOG_NETWORK_ADMIN_TOKEN || process.env.ARCBLOGHUB_ADMIN_TOKEN || '',
  payment = { enabled: false },
  verifyPayment = null,
} = {}) {
  if (payment.enabled && !verifyPayment) verifyPayment = createTbaPaymentVerifier(payment);
  const store = new MarketStore({ dataDir, seedDir, seedPrices, requirePaid: payment.enabled });
  function requireAdmin(req) {
    if (!adminToken) return;
    const supplied = String(req.headers['x-arcblog-network-admin-token'] || req.headers['x-arcbloghub-admin-token'] || '');
    const expected = Buffer.from(adminToken);
    const actual = Buffer.from(supplied);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      const error = new Error('a valid ArcBlog Network admin token is required for this operation');
      error.statusCode = 401;
      throw error;
    }
  }
  for (const candidate of contentSources) {
    try {
      const source = normalizeSource(candidate);
      if (!store.listSources().some((existing) => existing.id === source.id)) store.addSource(source);
    } catch (error) {
      console.warn(`ignoring invalid initial content source: ${error.message}`);
    }
  }
  const contentFeed = createContentFeed({ getSources: () => store.listSources(), cacheTtlMs: contentCacheTtlMs });
  const displayTheme = (theme) => payment.enabled
    ? { ...theme, price: { ...theme.price, currency: payment.symbol } }
    : theme;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      const method = req.method || 'GET';
      const baseUrl = process.env.ARCBLOG_NETWORK_PUBLIC_URL || process.env.ARCBLOGHUB_PUBLIC_URL || `http://${req.headers.host || '127.0.0.1:4310'}`;

      if (method === 'GET' && pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          name: 'ArcBlog Network',
          demoPayments: !payment.enabled,
          payment: payment.enabled ? payment.scheme : 'disabled',
          themes: store.state.themes.length,
          contentSources: store.state.sources.length,
        });
      }
      if (method === 'GET' && pathname === '/api/config') {
        return json(res, 200, {
          demoPayments: !payment.enabled,
          currency: payment.enabled ? payment.symbol : 'DEMO_CREDIT',
          payment: publicPaymentConfig(payment),
          adminRequired: Boolean(adminToken),
          contentSources: store.listSources().length,
          arcblogUrl,
          installTransport: 'arcblog CLI --link (custom-scheme handler is not registered in this prototype)',
        });
      }
      if (method === 'GET' && pathname === '/api/signing-key') {
        return json(res, 200, store.signingKeyInfo());
      }
      if (method === 'GET' && pathname === '/api/catalog') {
        return json(res, 200, { themes: store.listThemes().map(displayTheme) });
      }
      if (method === 'GET' && pathname === '/api/sources') {
        return json(res, 200, { sources: store.listSources() });
      }
      if (method === 'POST' && pathname === '/api/sources') {
        requireAdmin(req);
        const body = await readJson(req);
        let source;
        try {
          source = normalizeSource(body);
          await fetchArcBlogSource(source);
        } catch (error) {
          const wrapped = new Error(`content source is not a readable public ArcBlog: ${error.message}`);
          wrapped.statusCode = 422;
          throw wrapped;
        }
        const saved = store.addSource(source);
        contentFeed.invalidate();
        return json(res, 201, { ok: true, source: saved });
      }
      const sourceRoute = /^\/api\/sources\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && sourceRoute) {
        requireAdmin(req);
        const removed = store.removeSource(sourceRoute[1]);
        contentFeed.invalidate();
        return json(res, 200, { ok: true, removed });
      }
      if (method === 'GET' && pathname === '/api/content') {
        return json(res, 200, await contentFeed.read({ refresh: url.searchParams.get('refresh') === '1' }));
      }
      const detail = /^\/api\/themes\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && detail) {
        return json(res, 200, displayTheme(store.publicTheme(store.requireTheme(detail[1], detail[2]))));
      }
      const preview = /^\/themes\/([^/]+)\/([^/]+)\/(preview\.html|theme\.css|tokens\.json|theme\.json)$/.exec(pathname);
      if (method === 'GET' && preview) {
        const entry = store.requireTheme(preview[1], preview[2]);
        const files = store.archiveFiles(entry);
        let body = files.get(preview[3]);
        if (!body && preview[3] === 'preview.html') body = Buffer.from(renderPreview(entry.manifest, entry.tokens));
        if (!body) return json(res, 404, { error: 'file not in theme archive' });
        return bytes(res, 200, body, MIME[extname(preview[3])] || 'application/octet-stream');
      }
      if (method === 'POST' && pathname === '/api/uploads') {
        requireAdmin(req);
        const body = await readJson(req);
        if (typeof body.contentBase64 !== 'string') throw new Error('contentBase64 is required');
        const buffer = Buffer.from(body.contentBase64, 'base64');
        const result = store.importArchive({
          buffer,
          filename: String(body.filename || 'upload.tgz').slice(0, 200),
          priceAmount: body.priceAmount ?? 0,
          sellerName: String(body.sellerName || '').slice(0, 120),
          source: 'upload',
        });
        return json(res, 201, { ok: true, theme: displayTheme(result) });
      }
      if (method === 'POST' && pathname === '/api/payment-invoices') {
        if (!payment.enabled) return json(res, 404, { ok: false, error: 'payments are disabled on this market' });
        const body = await readJson(req);
        const invoice = store.createPaymentInvoice({
          id: body.themeId,
          version: body.version,
          buyerDid: body.buyerDid,
          payerAddress: body.payerAddress,
          payment,
        });
        return json(res, 201, { ok: true, invoice });
      }
      const invoiceRoute = /^\/api\/payment-invoices\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && invoiceRoute) {
        return json(res, 200, { ok: true, invoice: store.getPaymentInvoice(invoiceRoute[1]) });
      }
      const confirmRoute = /^\/api\/payment-invoices\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && confirmRoute) {
        if (!payment.enabled) return json(res, 404, { ok: false, error: 'payments are disabled on this market' });
        const invoice = store.getPaymentInvoice(confirmRoute[1]);
        const body = await readJson(req);
        const hash = normalizeTxHash(body.txHash);
        let evidence;
        if (invoice.status === 'paid') {
          if (invoice.txHash !== hash) {
            const error = new PaymentError('PAYMENT_ALREADY_SETTLED', 'this invoice was already paid by a different transaction', 409);
            throw error;
          }
          evidence = invoice.evidence;
        } else {
          if (invoice.status === 'expired') {
            throw new PaymentError('PAYMENT_EXPIRED', 'payment invoice has expired', 410);
          }
          evidence = await verifyPayment(invoice, hash);
        }
        const result = store.settlePaymentInvoice(invoice.id, hash, evidence, { baseUrl });
        return json(res, 200, { ok: true, ...result });
      }
      if (method === 'POST' && pathname === '/api/purchases') {
        const body = await readJson(req);
        const result = store.purchase({
          id: body.themeId,
          version: body.version,
          buyerDid: body.buyerDid,
          baseUrl,
        });
        return json(res, 201, { ok: true, ...result });
      }
      const intentRoute = /^\/api\/install-intents\/([^/]+)(\/package)?$/.exec(pathname);
      if (method === 'GET' && intentRoute) {
        const intent = store.findIntent(intentRoute[1]);
        if (intentRoute[2]) {
          store.installIntent(intentRoute[1]);
          const entry = store.requireTheme(intent.theme.id, intent.theme.version);
          return bytes(res, 200, store.archiveBytes(entry), 'application/gzip', {
            'content-disposition': `attachment; filename="${entry.id}-${entry.version}.tgz"`,
            'x-arcblog-theme-sha256': entry.sha256,
          });
        }
        return json(res, 200, store.installIntent(intentRoute[1]));
      }
      if (method === 'POST' && /^\/api\/install-intents\/[^/]+\/request$/.test(pathname)) {
        const id = pathname.split('/')[3];
        store.installIntent(id);
        store.recordInstall(id);
        return json(res, 200, { ok: true, intentId: id, note: 'install requested; the node still validates and activates locally' });
      }
      const installPage = /^\/install\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && installPage) {
        const intent = store.findIntent(installPage[1]);
        const signed = store.installIntent(intent.id);
        const intentUrl = `${baseUrl}/api/install-intents/${encodeURIComponent(intent.id)}`;
        const installLink = `arcblog://theme/install?market=${encodeURIComponent(baseUrl)}&intent=${encodeURIComponent(intent.id)}`;
        return bytes(res, 200, Buffer.from(renderInstallPage(intent, intentUrl, installLink, arcblogUrl, signed.license.kind === 'purchase', signed.license.payment)), 'text/html; charset=utf-8', {
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        });
      }
      if (method === 'GET' || method === 'HEAD') {
        const path = pathname === '/' || !pathname.startsWith('/api/') ? safeStatic(pathname) : null;
        if (path && existsSync(path) && statSync(path).isFile()) {
          const body = readFileSync(path);
          const ext = extname(path);
          const headers = {
            'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'self'",
          };
          res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'content-length': body.length, ...headers });
          if (method === 'HEAD') res.end();
          else res.end(body);
          return;
        }
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.statusCode || (/required|must|invalid|expired|not found/i.test(err.message) ? 400 : 500);
      if (status >= 500) console.error(err);
      return json(res, status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
  });

  return {
    server,
    store,
    listen(port = 4310, host = '127.0.0.1') {
      return new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolveListen({ port: server.address().port, host }));
      });
    },
    close() {
      return new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

function option(args, name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

function initialContentSources(args) {
  if (process.env.ARCBLOG_SOURCES) {
    try {
      const parsed = JSON.parse(process.env.ARCBLOG_SOURCES);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      throw new Error('ARCBLOG_SOURCES must be a JSON array');
    }
  }
  const baseUrl = option(args, 'arcblog-url', process.env.ARCBLOG_URL || '');
  if (!baseUrl) return [];
  return [{
    id: 'local-arcblog',
    label: 'ArcBlog (local)',
    baseUrl,
    blocklet: option(args, 'arcblog-blocklet', process.env.ARCBLOG_URL_BLOCKLET || 'arcblog'),
  }];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = argv.slice(2);
  const configuredAdminToken = process.env.ARCBLOG_NETWORK_ADMIN_TOKEN || process.env.ARCBLOGHUB_ADMIN_TOKEN || '';
  if (process.env.NODE_ENV === 'production' && !configuredAdminToken) {
    throw new Error('ARCBLOG_NETWORK_ADMIN_TOKEN is required when NODE_ENV=production');
  }
  const dataDir = option(args, 'data', DEFAULT_DATA_DIR);
  mkdirSync(dataDir, { recursive: true });
  const payment = paymentConfigFromEnv();
  const app = createMarketplace({
    dataDir,
    seedDir: option(args, 'seed', join(ROOT, '../../ArcBlog-theme/dist')),
    contentSources: initialContentSources(args),
    arcblogUrl: option(args, 'arcblog-url', process.env.ARCBLOG_URL) || undefined,
    payment,
  });
  const { port, host } = await app.listen(Number(option(args, 'port', process.env.PORT || 4310)));
  console.log(`ArcBlog Network running at http://${host}:${port}`);
  console.log(`Catalog: ${app.store.state.themes.length} themes · ${payment.enabled ? `TBA payments (${payment.network})` : 'demo payments only'}`);
  console.log(`Admin mutations: ${configuredAdminToken ? 'token required' : 'open (local development mode)'}`);
}
