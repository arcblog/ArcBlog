import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildTheme } from '../../ArcBlog-theme/src/build.mjs';
import { canonicalJson } from '../../ArcBlog-theme/src/protocol.mjs';
import { PaymentError, inspectTransferTx, paymentConfigFromEnv, toAtomicAmount } from '../network/src/payment.mjs';
import { createMarketplace } from '../network/src/server.mjs';

const TBA_FIXTURE = {
  code: 'OK',
  info: {
    hash: 'BC5B94E86999C87BB5D3F0325D317F6DD192F3CCF36586A751848522CBDC4DB3',
    height: '0',
    code: 'OK',
    time: '2026-12-28T01:00:04.454Z',
    sender: 'z1R2L8xdB8seLqrq9Myadzubpgy7dNQwh8g',
    receiver: 'z1WAT8YcDwiA66qbcnVQNuXWwoiEEnLUTyM',
    tx: {
      chainId: 'beta',
      from: 'z1R2L8xdB8seLqrq9Myadzubpgy7dNQwh8g',
      itxJson: {
        _type: 'TransferV2Tx',
        type_url: 'fg:t:transfer_v2',
        to: 'z1WAT8YcDwiA66qbcnVQNuXWwoiEEnLUTyM',
        assets: [],
        tokens: [{ address: 'z35n6UoHSi9MED4uaQy6ozFgKPaZj2UKrurBG', value: '100000000000000' }],
      },
    },
  },
};

function fixtureInvoice(overrides = {}) {
  return {
    sender: undefined,
    payerAddress: 'z1R2L8xdB8seLqrq9Myadzubpgy7dNQwh8g',
    receiver: 'z1WAT8YcDwiA66qbcnVQNuXWwoiEEnLUTyM',
    tokenId: 'z35n6UoHSi9MED4uaQy6ozFgKPaZj2UKrurBG',
    amount: '100000000000000',
    network: 'beta',
    createdAt: '2026-12-28T00:59:00.000Z',
    expiresAt: '2026-12-28T01:30:00.000Z',
    ...overrides,
  };
}

test('inspectTransferTx accepts a real-shaped TBA transfer and rejects mismatches', () => {
  const evidence = inspectTransferTx(TBA_FIXTURE, fixtureInvoice());
  assert.equal(evidence.type, 'TransferV2Tx');
  assert.equal(evidence.txHash, TBA_FIXTURE.info.hash.toLowerCase());
  assert.equal(evidence.sender, TBA_FIXTURE.info.sender);
  assert.equal(evidence.receiver, TBA_FIXTURE.info.receiver);
  assert.equal(evidence.tokenId, TBA_FIXTURE.info.tx.itxJson.tokens[0].address);
  assert.equal(evidence.amount, TBA_FIXTURE.info.tx.itxJson.tokens[0].value);

  const cases = [
    ['PAYMENT_WRONG_SENDER', { payerAddress: 'zWrongSender' }],
    ['PAYMENT_WRONG_RECEIVER', { receiver: 'zWrongReceiver' }],
    ['PAYMENT_WRONG_TOKEN', { tokenId: 'zWrongToken' }],
    ['PAYMENT_WRONG_AMOUNT', { amount: '100000000000001' }],
    ['PAYMENT_WRONG_NETWORK', { network: 'main' }],
    ['PAYMENT_TOO_EARLY', { createdAt: '2026-12-28T02:00:00.000Z', expiresAt: '2026-12-28T03:00:00.000Z' }],
    ['PAYMENT_EXPIRED', { expiresAt: '2026-12-28T01:00:00.000Z' }],
  ];
  for (const [code, overrides] of cases) {
    assert.throws(() => inspectTransferTx(TBA_FIXTURE, fixtureInvoice(overrides)), (error) => error instanceof PaymentError && error.code === code, code);
  }
  assert.throws(
    () => inspectTransferTx({ code: 'OK', info: { ...TBA_FIXTURE.info, code: 'INVALID_SIGNATURE' } }, fixtureInvoice()),
    (error) => error.code === 'PAYMENT_TX_FAILED',
  );
});

test('payment configuration is explicit and fails closed on partial opt-in', () => {
  assert.deepEqual(paymentConfigFromEnv({}), { enabled: false });
  assert.deepEqual(paymentConfigFromEnv({ ARCBLOG_NETWORK_PAYMENT_MODE: 'off' }), { enabled: false });
  assert.throws(() => paymentConfigFromEnv({ ARCBLOG_NETWORK_PAYMENT_MODE: 'tba' }), /ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST/);
  assert.throws(() => paymentConfigFromEnv({ ARCBLOG_NETWORK_PAYMENT_MODE: 'paypal' }), /must be "tba" or "off"/);
  const config = paymentConfigFromEnv({
    ARCBLOG_NETWORK_PAYMENT_MODE: 'tba',
    ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST: 'https://beta.abtnetwork.io/api/',
    ARCBLOG_NETWORK_PAYMENT_NETWORK: 'beta',
    ARCBLOG_NETWORK_PAYMENT_TOKEN_ID: 'zToken',
    ARCBLOG_NETWORK_PAYMENT_RECEIVER: 'zMerchant',
  });
  assert.equal(config.enabled, true);
  assert.equal(config.symbol, 'TBA');
  assert.equal(config.decimals, 18);
  assert.equal(toAtomicAmount(29, 18), '29000000000000000000');
  const legacyConfig = paymentConfigFromEnv({
    ARCBLOGHUB_PAYMENT_MODE: 'tba',
    ARCBLOGHUB_PAYMENT_CHAIN_HOST: 'https://beta.abtnetwork.io/api/',
    ARCBLOGHUB_PAYMENT_NETWORK: 'beta',
    ARCBLOGHUB_PAYMENT_TOKEN_ID: 'zToken',
    ARCBLOGHUB_PAYMENT_RECEIVER: 'zMerchant',
  });
  assert.deepEqual(legacyConfig, config, 'pre-migration ARCBLOGHUB_* env names remain accepted');
});

async function withPaidMarket(fn) {
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-payment-'));
  const built = join(root, 'built');
  const entry = buildTheme('magazine', { out: built });
  const archive = readFileSync(join(built, entry.file));
  const payment = {
    enabled: true,
    scheme: 'tba',
    chainHost: 'https://beta.abtnetwork.io/api/',
    network: 'beta',
    tokenId: 'z35n6UoHSi9MED4uaQy6ozFgKPaZj2UKrurBG',
    symbol: 'TBA',
    decimals: 18,
    receiver: 'zMerchantReceiverForTests',
    ttlMs: 60 * 60 * 1000,
  };
  const goodTx = new Set(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
  let calls = 0;
  const verifyPayment = async (invoice, txHash) => {
    calls += 1;
    if (!goodTx.has(txHash)) throw new PaymentError('PAYMENT_WRONG_AMOUNT', 'fixture verifier: unknown transaction', 422);
    return {
      txHash,
      type: 'TransferV2Tx',
      sender: invoice.payerAddress,
      receiver: invoice.receiver,
      tokenId: invoice.tokenId,
      amount: invoice.amount,
      time: new Date().toISOString(),
      network: invoice.network,
      height: '1',
    };
  };
  const app = createMarketplace({ dataDir: join(root, 'data'), seedDir: null, arcblogUrl: 'https://blog.example.test/', payment, verifyPayment });
  const { port } = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ app, base, archive, entry, calls: () => calls });
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function uploadPaidTheme(base, archive, entry, priceAmount = 29) {
  const uploaded = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename: entry.file, contentBase64: archive.toString('base64'), priceAmount, sellerName: 'Theme Lab' }),
  });
  assert.equal(uploaded.status, 201);
  return (await uploaded.json()).theme;
}

test('TBA invoice → chain evidence → paid order → signed install intent', async () => {
  await withPaidMarket(async ({ app, base, archive, entry }) => {
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(config.payment.enabled, true);
    assert.equal(config.payment.scheme, 'tba');
    assert.equal(config.currency, 'TBA');
    assert.equal(config.demoPayments, false);
    await uploadPaidTheme(base, archive, entry);

    const catalog = await (await fetch(`${base}/api/catalog`)).json();
    assert.equal(catalog.themes[0].price.currency, 'TBA');
    assert.equal(catalog.themes[0].price.amount, 29);

    const demo = await fetch(`${base}/api/purchases`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeId: 'magazine', version: entry.version, buyerDid: 'did:key:zDemoBuyer' }),
    });
    assert.equal(demo.status, 402);
    assert.equal((await demo.json()).code, 'PAYMENT_REQUIRED');

    const create = await fetch(`${base}/api/payment-invoices`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeId: 'magazine', version: entry.version, buyerDid: 'did:key:zDemoBuyer', payerAddress: 'z1PayersAddressForTest' }),
    });
    assert.equal(create.status, 201);
    const { invoice } = await create.json();
    assert.equal(invoice.status, 'pending');
    assert.equal(invoice.amount, '29000000000000000000');
    assert.equal(invoice.amountDisplay, '29 TBA');
    assert.equal(invoice.payerAddress, 'z1PayersAddressForTest');

    const badHash = await fetch(`${base}/api/payment-invoices/${invoice.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'not-a-hash' }),
    });
    assert.equal(badHash.status, 400);
    assert.equal((await badHash.json()).code, 'PAYMENT_INVALID_TX_HASH');

    const wrong = await fetch(`${base}/api/payment-invoices/${invoice.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'd'.repeat(64) }),
    });
    assert.equal(wrong.status, 422);
    assert.equal((await wrong.json()).code, 'PAYMENT_WRONG_AMOUNT');
    assert.equal((await (await fetch(`${base}/api/payment-invoices/${invoice.id}`)).json()).invoice.status, 'pending');

    const confirmed = await fetch(`${base}/api/payment-invoices/${invoice.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'a'.repeat(64) }),
    });
    assert.equal(confirmed.status, 200);
    const paid = await confirmed.json();
    assert.equal(paid.invoice.status, 'paid');
    assert.equal(paid.order.status, 'paid');
    assert.equal(paid.order.payment.txHash, 'a'.repeat(64));
    assert.equal(paid.order.payment.invoiceId, invoice.id);

    const intentId = new URL(paid.installLink).searchParams.get('intent');
    const intent = await (await fetch(`${base}/api/install-intents/${intentId}`)).json();
    assert.equal(intent.license.kind, 'purchase');
    assert.equal(intent.license.payment.txHash, 'a'.repeat(64));
    assert.equal(intent.license.payment.invoiceId, invoice.id);
    const keyInfo = await (await fetch(`${base}/api/signing-key`)).json();
    const { signature, ...unsignedIntent } = intent;
    assert.equal(verify(
      null,
      Buffer.from(canonicalJson(unsignedIntent)),
      createPublicKey(keyInfo.publicKeyPem),
      Buffer.from(signature.value, 'base64'),
    ), true, 'the paid install intent signature must cover the purchase licence');
    const page = await fetch(paid.installPage);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /paid install intent/);

    const again = await fetch(`${base}/api/payment-invoices/${invoice.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'a'.repeat(64) }),
    });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).order.id, paid.order.id, 'confirmation must be idempotent');
    const otherTx = await fetch(`${base}/api/payment-invoices/${invoice.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'b'.repeat(64) }),
    });
    assert.equal(otherTx.status, 409);
    assert.equal(app.store.state.orders.length, 1);
  });
});

test('payment invoice expiry, free-theme rejection, and one-time transaction binding', async () => {
  await withPaidMarket(async ({ app, base, archive, entry }) => {
    await uploadPaidTheme(base, archive, entry, 29);
    const make = async () => (await (await fetch(`${base}/api/payment-invoices`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeId: 'magazine', version: entry.version, buyerDid: 'did:key:zBuyer', payerAddress: 'z1PayersAddressForTest' }),
    })).json()).invoice;

    const first = await make();
    const second = await make();
    const confirm1 = await fetch(`${base}/api/payment-invoices/${first.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'b'.repeat(64) }),
    });
    assert.equal(confirm1.status, 200);
    const reused = await fetch(`${base}/api/payment-invoices/${second.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'b'.repeat(64) }),
    });
    assert.equal(reused.status, 409);
    assert.equal((await reused.json()).code, 'PAYMENT_TX_REUSED');

    const stale = await make();
    const record = app.store.state.invoices.find((item) => item.id === stale.id);
    record.expiresAt = new Date(Date.now() - 1000).toISOString();
    app.store.save();
    const expired = await fetch(`${base}/api/payment-invoices/${stale.id}`);
    assert.equal((await expired.json()).invoice.status, 'expired');
    const late = await fetch(`${base}/api/payment-invoices/${stale.id}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'c'.repeat(64) }),
    });
    assert.equal(late.status, 410);
    assert.equal((await late.json()).code, 'PAYMENT_EXPIRED');

    // Mark the listing price as zero and try to create an invoice.
    app.store.setPrice('magazine', entry.version, 0);
    const free = await fetch(`${base}/api/payment-invoices`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeId: 'magazine', version: entry.version, buyerDid: 'did:key:zBuyer', payerAddress: 'z1PayersAddressForTest' }),
    });
    assert.equal(free.status, 422);
  });
});
