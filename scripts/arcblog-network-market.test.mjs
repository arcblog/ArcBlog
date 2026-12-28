import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildTheme } from '../../ArcBlog-theme/src/build.mjs';
import { canonicalJson, readThemeArchive } from '../../ArcBlog-theme/src/protocol.mjs';
import { createMarketplace } from '../network/src/server.mjs';
import { MarketStore } from '../network/src/store.mjs';

async function withMarket(fn) {
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-test-'));
  const built = join(root, 'built');
  const entry = buildTheme('magazine', { out: built });
  const archive = readFileSync(join(built, entry.file));
  const app = createMarketplace({ dataDir: join(root, 'data'), seedDir: null, arcblogUrl: 'https://blog.example.test/' });
  const { port } = await app.listen(0);
  try {
    await fn({ app, port, archive, entry });
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function waitForReady(port) {
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      /* server not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('marketplace did not start');
}

test('upload → catalog → preview → purchase → install intent → package', async () => {
  await withMarket(async ({ port, archive, entry }) => {
    await waitForReady(port);
    const base = `http://127.0.0.1:${port}`;
    for (const asset of ['/', '/style.css', '/app.js']) {
      assert.equal((await fetch(`${base}${asset}`)).status, 200, `${asset} must be served with its real content type`);
    }
    const uploaded = await fetch(`${base}/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: entry.file, contentBase64: archive.toString('base64'), priceAmount: 29, sellerName: 'Theme Lab' }),
    });
    assert.equal(uploaded.status, 201);
    const catalog = await (await fetch(`${base}/api/catalog`)).json();
    assert.equal(catalog.themes.length, 1);
    assert.equal(catalog.themes[0].id, 'magazine');
    assert.equal(catalog.themes[0].price.amount, 29);
    assert.equal(catalog.themes[0].price.currency, 'DEMO_CREDIT');

    const preview = await fetch(`${base}${catalog.themes[0].previewUrl}`);
    assert.equal(preview.status, 200);
    const html = await preview.text();
    assert.match(html, /data-arcblog-theme="magazine"/);
    const css = await fetch(`${base}/themes/magazine/${entry.version}/theme.css`);
    assert.equal(css.status, 200);

    const orderRes = await fetch(`${base}/api/purchases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeId: 'magazine', version: entry.version, buyerDid: 'did:key:zDemoBuyer' }),
    });
    assert.equal(orderRes.status, 201);
    const order = await orderRes.json();
    assert.equal(order.order.status, 'demo-paid');
    assert.match(order.installLink, /^arcblog:\/\/theme\/install\?/);
    assert.match(order.installPage, /\/install\/int_/);
    assert.equal(order.order.buyerDid, 'did:key:zDemoBuyer');
    assert.equal(order.order.amount, 29);

    const page = await fetch(order.installPage);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /demo install intent/);

    const link = new URL(order.installLink);
    const intentId = link.searchParams.get('intent');
    const intentRes = await fetch(`${base}/api/install-intents/${intentId}`);
    assert.equal(intentRes.status, 200);
    const intent = await intentRes.json();
    assert.equal(intent.schema, 'arcblog.theme-install-intent.v1');
    assert.equal(intent.theme.sha256, entry.sha256);
    assert.equal(intent.theme.id, 'magazine');
    assert.equal(intent.theme.version, entry.version);
    assert.equal(intent.license.kind, 'demo');
    const keyInfo = await (await fetch(`${base}/api/signing-key`)).json();
    assert.equal(keyInfo.schema, 'arcblog.network.signing-key.v1');
    assert.equal(keyInfo.algorithm, 'Ed25519');
    assert.equal(intent.signature.algorithm, 'Ed25519');
    assert.equal(intent.signature.keyId, keyInfo.keyId);
    const { signature, ...unsignedIntent } = intent;
    assert.equal(
      verify(null, Buffer.from(canonicalJson(unsignedIntent)), createPublicKey(keyInfo.publicKeyPem), Buffer.from(signature.value, 'base64')),
      true,
      'the install intent must verify against the published marketplace Ed25519 key',
    );

    const packageRes = await fetch(intent.packageUrl);
    const packageBytes = Buffer.from(await packageRes.arrayBuffer());
    assert.equal(packageBytes.length, entry.bytes);
    assert.equal(readThemeArchive(packageBytes).sha256, entry.sha256);
    assert.equal(readThemeArchive(packageBytes).manifest.id, 'magazine');
  });
});

test('configured admin token gates marketplace and content-source writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-admin-'));
  const app = createMarketplace({ dataDir: join(root, 'data'), seedDir: null, adminToken: 'test-admin-secret' });
  const { port } = await app.listen(0);
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitForReady(port);
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(config.adminRequired, true);
    const body = JSON.stringify({ filename: 'x.tgz', contentBase64: '', priceAmount: 0 });
    const anonymous = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(anonymous.status, 401);
    const wrong = await fetch(`${base}/api/uploads`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-arcblog-network-admin-token': 'wrong' }, body,
    });
    assert.equal(wrong.status, 401);
    const authorized = await fetch(`${base}/api/uploads`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-arcblog-network-admin-token': 'test-admin-secret' }, body,
    });
    assert.equal(authorized.status, 422, 'the correct token passes the gate and reaches archive validation');
    const legacyHeader = await fetch(`${base}/api/uploads`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-arcbloghub-admin-token': 'test-admin-secret' }, body,
    });
    assert.equal(legacyHeader.status, 422, 'the pre-migration admin header remains accepted during the rename');
    const anonymousSource = await fetch(`${base}/api/sources`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(anonymousSource.status, 401);
    assert.equal((await fetch(`${base}/api/catalog`)).status, 200, 'public reads remain anonymous');
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('market rejects invalid packages and duplicate versions', async () => {
  await withMarket(async ({ port, archive, entry }) => {
    await waitForReady(port);
    const base = `http://127.0.0.1:${port}`;
    const invalid = await fetch(`${base}/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'bad.tgz', contentBase64: Buffer.from('not a theme').toString('base64') }),
    });
    assert.equal(invalid.status, 422);
    const body = { filename: entry.file, contentBase64: archive.toString('base64'), priceAmount: 0 };
    const first = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(first.status, 201);
    const second = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(second.status, 409);
    const noBuyer = await fetch(`${base}/api/purchases`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ themeId: 'magazine', version: entry.version }) });
    assert.equal(noBuyer.status, 400);
  });
});

test('a pre-migration Hub state file is read and saved as the ArcBlog Network schema', () => {
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-legacy-state-'));
  try {
    const statePath = join(root, 'state.json');
    writeFileSync(statePath, JSON.stringify({
      schema: 'arcbloghub.state.v1',
      themes: [], orders: [], intents: [], invoices: [], sources: [],
    }));
    const store = new MarketStore({ dataDir: root });
    assert.equal(store.state.schema, 'arcblog.network.state.v1');
    store.save();
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).schema, 'arcblog.network.state.v1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
