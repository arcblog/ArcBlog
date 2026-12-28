import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readThemeArchive, sha256 } from '../../../ArcBlog-theme/src/protocol.mjs';
import { newInvoiceId, normalizeTxHash, toAtomicAmount } from './payment.mjs';
import { loadOrCreateSigningKey, signPayload, signingKeyInfo } from './signing.mjs';

const STATE_SCHEMA = 'arcblog.network.state.v1';
const LEGACY_STATE_SCHEMA = 'arcbloghub.state.v1';
export const DEMO_CURRENCY = 'DEMO_CREDIT';
const INTENT_TTL_MS = 24 * 60 * 60 * 1000;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function safeId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 240) throw new Error(`${label} is required`);
  return value.trim();
}

function normalizePrice(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1_000_000) throw new Error('priceAmount must be an integer from 0 to 1000000');
  return n;
}

function emptyState() {
  return { schema: STATE_SCHEMA, themes: [], orders: [], intents: [], invoices: [], sources: [] };
}

export class MarketStore {
  constructor({ dataDir, seedDir = null, seedPrices = {}, signingKey = null, requirePaid = false }) {
    this.dataDir = dataDir;
    this.packagesDir = join(dataDir, 'packages');
    this.statePath = join(dataDir, 'state.json');
    this.seedDir = seedDir;
    this.seedPrices = seedPrices;
    this.signingKey = signingKey || loadOrCreateSigningKey(dataDir);
    this.requirePaid = Boolean(requirePaid);
    mkdirSync(this.packagesDir, { recursive: true });
    this.state = this.load();
    if (this.state.themes.length === 0 && seedDir) this.seed();
  }

  load() {
    if (!existsSync(this.statePath)) return emptyState();
    const state = JSON.parse(readFileSync(this.statePath, 'utf8'));
    // The former standalone ArcBlogHub used the old schema name. Keep its local state readable after
    // the migration; the next save writes the ArcBlog Network schema.
    if (state.schema === LEGACY_STATE_SCHEMA) state.schema = STATE_SCHEMA;
    if (state.schema !== STATE_SCHEMA) throw new Error(`unsupported ArcBlog Network state schema: ${state.schema}`);
    state.themes ||= [];
    state.orders ||= [];
    state.intents ||= [];
    state.invoices ||= [];
    state.sources ||= [];
    for (const source of state.sources) source.publicUrl ||= source.baseUrl;
    return state;
  }

  save() {
    const temp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(temp, this.statePath);
  }

  seed() {
    const indexPath = join(this.seedDir, 'index.json');
    if (!existsSync(indexPath)) throw new Error(`cannot seed: ${indexPath} does not exist; run ArcBlog-theme build first`);
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    for (const row of index.themes || []) {
      if (this.getTheme(row.id, row.version)) continue;
      const buffer = readFileSync(join(this.seedDir, row.file));
      this.importArchive({
        buffer,
        priceAmount: this.seedPrices[row.id] ?? 0,
        sellerName: row.author?.name || 'ArcBlog Theme Lab',
        source: 'seed',
        uploadedAt: '2026-12-27T00:00:00.000Z',
      });
    }
    this.save();
  }

  key(id, version) {
    return `${id}@${version}`;
  }

  getTheme(id, version) {
    return this.state.themes.find((x) => x.id === id && x.version === version) || null;
  }

  requireTheme(id, version) {
    const entry = this.getTheme(id, version);
    if (!entry) {
      const error = new Error(`theme not found: ${id}@${version}`);
      error.statusCode = 404;
      throw error;
    }
    return entry;
  }

  archivePath(entry) {
    return join(this.packagesDir, entry.archive);
  }

  archiveBytes(entry) {
    return readFileSync(this.archivePath(entry));
  }

  archiveFiles(entry) {
    return readThemeArchive(this.archiveBytes(entry)).files;
  }

  publicTheme(entry) {
    return {
      id: entry.id,
      version: entry.version,
      name: entry.name,
      description: entry.description,
      kind: entry.kind,
      author: entry.author,
      license: entry.license,
      tags: entry.tags || [],
      price: entry.price,
      sha256: entry.sha256,
      bytes: entry.bytes,
      uploadedAt: entry.uploadedAt,
      sellerName: entry.sellerName,
      previewUrl: `/themes/${encodeURIComponent(entry.id)}/${encodeURIComponent(entry.version)}/preview.html`,
      manifest: entry.manifest,
      tokens: entry.tokens,
    };
  }

  listThemes() {
    return this.state.themes.map((entry) => this.publicTheme(entry));
  }

  importArchive({ buffer, filename = 'upload.tgz', priceAmount = 0, sellerName = 'Local seller', source = 'upload', uploadedAt = new Date().toISOString() }) {
    if (!Buffer.isBuffer(buffer)) throw new Error('archive buffer is required');
    if (buffer.length > 4 * 1024 * 1024) throw new Error('archive exceeds 4 MiB');
    const parsed = readThemeArchive(buffer);
    if (!parsed.ok) {
      const error = new Error(parsed.errors.join('; '));
      error.statusCode = 422;
      throw error;
    }
    const manifest = parsed.manifest;
    if (this.getTheme(manifest.id, manifest.version)) {
      const error = new Error(`theme already exists: ${manifest.id}@${manifest.version}`);
      error.statusCode = 409;
      throw error;
    }
    const digest = sha256(buffer);
    const archive = `${manifest.id}-${manifest.version}.tgz`;
    writeFileSync(join(this.packagesDir, archive), buffer);
    const entry = {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description,
      kind: manifest.kind,
      author: manifest.author,
      license: manifest.license,
      tags: manifest.tags || [],
      price: { amount: normalizePrice(priceAmount), currency: DEMO_CURRENCY },
      sha256: digest,
      bytes: buffer.length,
      uploadedAt,
      sellerName: String(sellerName || manifest.author?.name || '').slice(0, 120) || 'Local seller',
      archive,
      filename: String(filename),
      source,
      manifest: {
        schema: manifest.schema,
        id: manifest.id,
        version: manifest.version,
        name: manifest.name,
        description: manifest.description,
        kind: manifest.kind,
        author: manifest.author,
        license: manifest.license,
        compatibility: manifest.compatibility,
        capabilities: manifest.capabilities,
        tags: manifest.tags || [],
      },
      tokens: parsed.tokens,
    };
    this.state.themes.push(entry);
    this.save();
    return this.publicTheme(entry);
  }

  setPrice(id, version, priceAmount) {
    const entry = this.requireTheme(id, version);
    const amount = normalizePrice(priceAmount);
    entry.price = { amount, currency: DEMO_CURRENCY };
    this.save();
    return this.publicTheme(entry);
  }

  listSources() {
    return this.state.sources.map((source) => ({ ...source }));
  }

  addSource({ id, label, baseUrl, publicUrl = baseUrl, blocklet = 'arcblog' }) {
    if (this.state.sources.some((source) => source.id === id)) {
      const error = new Error(`content source already exists: ${id}`);
      error.statusCode = 409;
      throw error;
    }
    if (this.state.sources.some((source) => source.baseUrl === baseUrl && source.blocklet === blocklet)) {
      const error = new Error('this ArcBlog source is already connected');
      error.statusCode = 409;
      throw error;
    }
    const source = {
      id,
      label,
      baseUrl,
      publicUrl,
      blocklet,
      createdAt: new Date().toISOString(),
    };
    this.state.sources.push(source);
    this.save();
    return { ...source };
  }

  removeSource(id) {
    const index = this.state.sources.findIndex((source) => source.id === id);
    if (index < 0) {
      const error = new Error(`content source not found: ${id}`);
      error.statusCode = 404;
      throw error;
    }
    const [removed] = this.state.sources.splice(index, 1);
    this.save();
    return removed;
  }

  purchase({ id, version, buyerDid, baseUrl }) {
    if (this.requirePaid) {
      const error = new Error('this market accepts paid themes only through a TBA payment invoice');
      error.code = 'PAYMENT_REQUIRED';
      error.statusCode = 402;
      throw error;
    }
    const entry = this.requireTheme(id, version);
    const buyer = safeId(buyerDid, 'buyerDid');
    if (!/^did:[a-z0-9]+:.+/.test(buyer) && !/^did:key:z[A-Za-z0-9]+$/.test(buyer)) {
      // The prototype accepts did:key:zTest-style test identifiers too. It is deliberately
      // permissive and is not a DID resolver or authentication system.
      if (!buyer.startsWith('did:')) throw new Error('buyerDid must start with did:');
    }
    const now = new Date();
    const idSuffix = randomBytes(8).toString('hex');
    const order = {
      id: `ord_${idSuffix}`,
      theme: { id: entry.id, version: entry.version },
      buyerDid: buyer,
      amount: entry.price.amount,
      currency: entry.price.currency,
      status: 'demo-paid',
      createdAt: now.toISOString(),
      note: 'Local demo order — no real funds or chain transaction were moved.',
    };
    const intent = {
      id: `int_${idSuffix}`,
      orderId: order.id,
      theme: { ...order.theme },
      buyerDid: buyer,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + INTENT_TTL_MS).toISOString(),
      baseUrl,
    };
    this.state.orders.push(order);
    this.state.intents.push(intent);
    this.save();
    return {
      order,
      installLink: `arcblog://theme/install?market=${encodeURIComponent(baseUrl)}&intent=${encodeURIComponent(intent.id)}`,
      installPage: `${baseUrl}/install/${encodeURIComponent(intent.id)}`,
    };
  }

  createPaymentInvoice({ id, version, buyerDid, payerAddress, payment, now = new Date() }) {
    if (!payment?.enabled) {
      const error = new Error('payments are disabled on this market');
      error.code = 'PAYMENT_DISABLED';
      error.statusCode = 404;
      throw error;
    }
    const entry = this.requireTheme(id, version);
    const buyer = safeId(buyerDid, 'buyerDid');
    if (!buyer.startsWith('did:')) throw new Error('buyerDid must start with did:');
    const payer = safeId(payerAddress, 'payerAddress');
    if (!/^[A-Za-z0-9:_-]{6,128}$/.test(payer)) throw new Error('payerAddress is not a valid wallet address');
    if (!Number.isInteger(entry.price.amount) || entry.price.amount <= 0) {
      const error = new Error('free themes do not need a payment invoice');
      error.statusCode = 422;
      throw error;
    }
    const invoice = {
      schema: 'arcblog.network.payment-invoice.v1',
      id: newInvoiceId(),
      theme: { id: entry.id, version: entry.version },
      buyerDid: buyer,
      payerAddress: payer,
      amount: toAtomicAmount(entry.price.amount, payment.decimals),
      amountDisplay: `${entry.price.amount} ${payment.symbol}`,
      tokenId: payment.tokenId,
      symbol: payment.symbol,
      decimals: payment.decimals,
      network: payment.network,
      chainHost: payment.chainHost,
      receiver: payment.receiver,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + payment.ttlMs).toISOString(),
      status: 'pending',
      txHash: null,
      paidAt: null,
      orderId: null,
      intentId: null,
    };
    this.state.invoices.push(invoice);
    this.save();
    return clone(invoice);
  }

  getPaymentInvoice(id) {
    const invoice = this.state.invoices.find((item) => item.id === id);
    if (!invoice) {
      const error = new Error(`payment invoice not found: ${id}`);
      error.statusCode = 404;
      throw error;
    }
    if (invoice.status === 'pending' && Date.parse(invoice.expiresAt) < Date.now()) {
      invoice.status = 'expired';
      this.save();
    }
    return clone(invoice);
  }

  settlePaymentInvoice(id, txHash, evidence, { baseUrl, now = new Date() }) {
    const invoice = this.state.invoices.find((item) => item.id === id);
    if (!invoice) {
      const error = new Error(`payment invoice not found: ${id}`);
      error.statusCode = 404;
      throw error;
    }
    const hash = normalizeTxHash(evidence?.txHash || txHash);
    if (invoice.status === 'paid') {
      if (invoice.txHash !== hash) {
        const error = new Error('this invoice was already paid by a different transaction');
        error.code = 'PAYMENT_ALREADY_SETTLED';
        error.statusCode = 409;
        throw error;
      }
      const order = this.state.orders.find((item) => item.id === invoice.orderId);
      return {
        invoice: clone(invoice),
        order: clone(order),
        installLink: `arcblog://theme/install?market=${encodeURIComponent(baseUrl)}&intent=${encodeURIComponent(invoice.intentId)}`,
        installPage: `${baseUrl}/install/${encodeURIComponent(invoice.intentId)}`,
      };
    }
    if (invoice.status === 'expired' || Date.parse(invoice.expiresAt) < now.getTime()) {
      invoice.status = 'expired';
      this.save();
      const error = new Error('payment invoice has expired');
      error.code = 'PAYMENT_EXPIRED';
      error.statusCode = 410;
      throw error;
    }
    if (!evidence || evidence.tokenId !== invoice.tokenId || evidence.receiver !== invoice.receiver
      || evidence.amount !== invoice.amount || evidence.sender !== invoice.payerAddress
      || String(evidence.network || invoice.network) !== invoice.network) {
      const error = new Error('the payment evidence does not match the invoice');
      error.code = 'PAYMENT_EVIDENCE_MISMATCH';
      error.statusCode = 422;
      throw error;
    }
    if (this.state.invoices.some((item) => item.id !== invoice.id && item.txHash === hash)) {
      const error = new Error('this transaction hash has already been used by another invoice');
      error.code = 'PAYMENT_TX_REUSED';
      error.statusCode = 409;
      throw error;
    }
    const txTime = Date.parse(evidence.time);
    if (!Number.isFinite(txTime) || txTime < Date.parse(invoice.createdAt) - 120_000 || txTime > Date.parse(invoice.expiresAt)) {
      const error = new Error('the payment time is outside the invoice window');
      error.code = 'PAYMENT_TIME_MISMATCH';
      error.statusCode = 422;
      throw error;
    }
    const entry = this.requireTheme(invoice.theme.id, invoice.theme.version);
    if (entry.price.amount <= 0) {
      const error = new Error('invoice references a theme that is now free');
      error.statusCode = 409;
      throw error;
    }
    const nowIso = now.toISOString();
    const suffix = randomBytes(8).toString('hex');
    const order = {
      id: `ord_${suffix}`,
      theme: { id: entry.id, version: entry.version },
      buyerDid: invoice.buyerDid,
      amount: entry.price.amount,
      currency: invoice.symbol,
      status: 'paid',
      createdAt: nowIso,
      paidAt: nowIso,
      note: 'Paid via TBA. The chain transaction was checked against this invoice.',
      payment: {
        scheme: 'tba',
        invoiceId: invoice.id,
        txHash: hash,
        network: invoice.network,
        tokenId: invoice.tokenId,
        amount: invoice.amount,
        payerAddress: invoice.payerAddress,
        verifiedAt: nowIso,
      },
    };
    const intent = {
      id: `int_${suffix}`,
      orderId: order.id,
      theme: { ...order.theme },
      buyerDid: invoice.buyerDid,
      createdAt: nowIso,
      expiresAt: new Date(now.getTime() + INTENT_TTL_MS).toISOString(),
      baseUrl,
    };
    invoice.status = 'paid';
    invoice.txHash = hash;
    invoice.paidAt = nowIso;
    invoice.orderId = order.id;
    invoice.intentId = intent.id;
    invoice.evidence = clone(evidence);
    this.state.orders.push(order);
    this.state.intents.push(intent);
    this.save();
    return {
      invoice: clone(invoice),
      order,
      installLink: `arcblog://theme/install?market=${encodeURIComponent(baseUrl)}&intent=${encodeURIComponent(intent.id)}`,
      installPage: `${baseUrl}/install/${encodeURIComponent(intent.id)}`,
    };
  }

  findIntent(id) {
    const intent = this.state.intents.find((x) => x.id === id);
    if (!intent) {
      const error = new Error(`install intent not found: ${id}`);
      error.statusCode = 404;
      throw error;
    }
    if (Date.parse(intent.expiresAt) < Date.now()) {
      const error = new Error('install intent has expired');
      error.statusCode = 410;
      throw error;
    }
    return intent;
  }

  signingKeyInfo() {
    return signingKeyInfo(this.signingKey);
  }

  installIntent(id) {
    const intent = this.findIntent(id);
    const order = this.state.orders.find((item) => item.id === intent.orderId);
    if (this.requirePaid && order?.status !== 'paid') {
      const error = new Error('an install intent from a demo order is not usable on a paid market');
      error.code = 'PAYMENT_REQUIRED';
      error.statusCode = 402;
      throw error;
    }
    const entry = this.requireTheme(intent.theme.id, intent.theme.version);
    const unsigned = {
      schema: 'arcblog.theme-install-intent.v1',
      intentId: intent.id,
      orderId: intent.orderId,
      buyerDid: intent.buyerDid,
      issuedAt: intent.createdAt,
      expiresAt: intent.expiresAt,
      theme: {
        id: entry.id,
        version: entry.version,
        name: entry.name,
        kind: entry.kind,
        sha256: entry.sha256,
        bytes: entry.bytes,
      },
      packageUrl: `${intent.baseUrl}/api/install-intents/${encodeURIComponent(intent.id)}/package`,
      license: order?.status === 'paid'
        ? {
            kind: 'purchase',
            orderId: intent.orderId,
            payment: { ...order.payment },
          }
        : {
            kind: 'demo',
            orderId: intent.orderId,
            note: 'Prototype licence record only; no real purchase or chain settlement.',
          },
    };
    return {
      ...unsigned,
      signature: {
        algorithm: 'Ed25519',
        keyId: this.signingKey.keyId,
        value: signPayload(this.signingKey.privateKey, unsigned),
      },
    };
  }

  recordInstall(id) {
    const intent = this.findIntent(id);
    const order = this.state.orders.find((x) => x.id === intent.orderId);
    if (order) {
      order.installRequestedAt = new Date().toISOString();
      this.save();
    }
    return intent;
  }
}
