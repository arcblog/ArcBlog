/**
 * Local-first payment primitives for the built-in ArcBlog Network service.
 *
 * This is intentionally a single-merchant TBA invoice flow, not a replacement
 * for a payment platform: Network creates an invoice, the buyer transfers TBA from
 * a wallet they control, and Network verifies the public chain transaction before
 * recording a paid order. No money is ever sent by the server.
 *
 * The chain client is loaded lazily. When payments are disabled, none of this
 * is imported by the request path.
 */

import { randomBytes } from 'node:crypto';

export class PaymentError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function newInvoiceId() {
  return `inv_${randomBytes(10).toString('hex')}`;
}

export function normalizeTxHash(value) {
  const hash = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new PaymentError('PAYMENT_INVALID_TX_HASH', 'txHash must be a 64-character hex transaction hash');
  }
  return hash;
}

/** Convert an integer whole-token amount such as 29 to the chain's atomic string. */
export function toAtomicAmount(wholeAmount, decimals) {
  const amount = Number(wholeAmount);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('theme price amount must be a non-negative integer');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('payment token decimals must be an integer between 0 and 36');
  return (BigInt(amount) * 10n ** BigInt(decimals)).toString();
}

function requireValue(env, name, missing) {
  const value = String(env[name] ?? '').trim();
  if (!value) missing.push(name);
  return value;
}

/**
 * Build the explicit opt-in payment configuration.
 *
 *   ARCBLOG_NETWORK_PAYMENT_MODE=tba
 *   ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST=https://beta.abtnetwork.io/api/
 *   ARCBLOG_NETWORK_PAYMENT_NETWORK=beta
 *   ARCBLOG_NETWORK_PAYMENT_TOKEN_ID=z35n6...
 *   ARCBLOG_NETWORK_PAYMENT_RECEIVER=z...
 *   ARCBLOG_NETWORK_PAYMENT_TOKEN_SYMBOL=TBA   (optional, default TBA)
 *   ARCBLOG_NETWORK_PAYMENT_TOKEN_DECIMALS=18  (optional, default 18)
 *   ARCBLOG_NETWORK_PAYMENT_TTL_MS=1800000     (optional, default 30 minutes)
 *
 * Missing/partial configuration fails at startup instead of silently keeping
 * "demo" purchases active while the operator thinks real payment is enabled.
 */
export function paymentConfigFromEnv(env = process.env) {
  // ARCBLOG_NETWORK_* is the documented prefix. Keep the pre-migration
  // ARCBLOGHUB_* names readable so an existing local .env does not silently
  // fall back to demo payments after the service moved into ArcBlog.
  const read = (suffix, fallback = '') => env[`ARCBLOG_NETWORK_${suffix}`] ?? env[`ARCBLOGHUB_${suffix}`] ?? fallback;
  const mode = String(read('PAYMENT_MODE', 'off')).trim().toLowerCase();
  if (!mode || mode === 'off') return { enabled: false };
  if (mode !== 'tba') {
    throw new Error('ARCBLOG_NETWORK_PAYMENT_MODE must be "tba" or "off" (this version supports only the single-merchant TBA flow)');
  }
  const missing = [];
  const chainHost = requireValue({ ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST: read('PAYMENT_CHAIN_HOST') }, 'ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST', missing);
  const network = requireValue({ ARCBLOG_NETWORK_PAYMENT_NETWORK: read('PAYMENT_NETWORK') }, 'ARCBLOG_NETWORK_PAYMENT_NETWORK', missing);
  const tokenId = requireValue({ ARCBLOG_NETWORK_PAYMENT_TOKEN_ID: read('PAYMENT_TOKEN_ID') }, 'ARCBLOG_NETWORK_PAYMENT_TOKEN_ID', missing);
  const receiver = requireValue({ ARCBLOG_NETWORK_PAYMENT_RECEIVER: read('PAYMENT_RECEIVER') }, 'ARCBLOG_NETWORK_PAYMENT_RECEIVER', missing);
  if (missing.length) throw new Error(`payment mode "tba" is missing: ${missing.join(', ')}`);

  let parsed;
  try {
    parsed = new URL(chainHost);
  } catch {
    throw new Error('ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST must be a valid http(s) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('ARCBLOG_NETWORK_PAYMENT_CHAIN_HOST must be http(s)');

  const symbol = String(read('PAYMENT_TOKEN_SYMBOL', 'TBA')).trim().toUpperCase();
  if (!/^[A-Z0-9._-]{2,16}$/.test(symbol)) throw new Error('ARCBLOG_NETWORK_PAYMENT_TOKEN_SYMBOL is invalid');
  const decimals = Number(read('PAYMENT_TOKEN_DECIMALS', 18));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('ARCBLOG_NETWORK_PAYMENT_TOKEN_DECIMALS must be an integer between 0 and 36');
  }
  const ttlMs = Number(read('PAYMENT_TTL_MS', 30 * 60 * 1000));
  if (!Number.isInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 24 * 60 * 60 * 1000) {
    throw new Error('ARCBLOG_NETWORK_PAYMENT_TTL_MS must be an integer between 60000 and 86400000');
  }
  return { enabled: true, scheme: 'tba', chainHost: parsed.href, network, tokenId, symbol, decimals, receiver, ttlMs };
}

export function publicPaymentConfig(payment = { enabled: false }) {
  if (!payment || !payment.enabled) return { enabled: false };
  return {
    enabled: true,
    scheme: payment.scheme || 'tba',
    chainHost: payment.chainHost,
    network: payment.network,
    tokenId: payment.tokenId,
    symbol: payment.symbol,
    decimals: payment.decimals,
    receiver: payment.receiver,
    ttlMs: payment.ttlMs,
  };
}

function inspectTransferTx(response, invoice) {
  if (response?.code !== 'OK' || !response.info) {
    throw new PaymentError('PAYMENT_TX_NOT_FOUND', 'the transaction was not found or the chain did not return a valid receipt', 422);
  }
  const info = response.info;
  if (info.code && info.code !== 'OK') {
    throw new PaymentError('PAYMENT_TX_FAILED', `the chain marked the transaction ${info.code}`, 422);
  }
  const itx = info.tx?.itxJson;
  const type = itx?._type || info.tx?.typeUrl || info.tx?.type_url || '';
  if (type !== 'TransferV2Tx' && type !== 'fg:t:transfer_v2') {
    throw new PaymentError('PAYMENT_WRONG_TX_TYPE', 'the transaction must be a TransferV2Tx', 422);
  }
  const sender = String(info.sender || info.tx?.from || '');
  const to = String(itx.to || '');
  const receiver = String(info.receiver || '');
  if (!sender || sender !== String(invoice.payerAddress)) {
    throw new PaymentError('PAYMENT_WRONG_SENDER', 'the transaction sender does not match the invoice payer address', 422);
  }
  if (!to || to !== String(invoice.receiver) || (receiver && receiver !== String(invoice.receiver))) {
    throw new PaymentError('PAYMENT_WRONG_RECEIVER', 'the transaction was not sent to the invoice receiver', 422);
  }
  if (String(info.tx?.chainId || '') && String(info.tx.chainId) !== String(invoice.network)) {
    throw new PaymentError('PAYMENT_WRONG_NETWORK', 'the transaction chain does not match the invoice network', 422);
  }

  const tokens = Array.isArray(itx.tokens) ? itx.tokens : [];
  const token = tokens.find((item) => item?.address === invoice.tokenId);
  if (!token) {
    throw new PaymentError('PAYMENT_WRONG_TOKEN', 'the transaction does not pay the configured token', 422);
  }
  let paidAmount;
  try {
    paidAmount = BigInt(String(token.value));
  } catch {
    throw new PaymentError('PAYMENT_WRONG_AMOUNT', 'the transaction token amount is not an integer', 422);
  }
  if (paidAmount !== BigInt(String(invoice.amount))) {
    throw new PaymentError('PAYMENT_WRONG_AMOUNT', 'the transaction amount does not match the invoice amount', 422);
  }

  const txTime = Date.parse(info.time);
  const createdAt = Date.parse(invoice.createdAt);
  const expiresAt = Date.parse(invoice.expiresAt);
  if (!Number.isFinite(txTime) || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) {
    throw new PaymentError('PAYMENT_INVALID_TIME', 'the invoice or transaction time is invalid', 422);
  }
  if (txTime < createdAt - 120_000) {
    throw new PaymentError('PAYMENT_TOO_EARLY', 'the transaction predates the invoice', 422);
  }
  if (txTime > expiresAt) {
    throw new PaymentError('PAYMENT_EXPIRED', 'the transaction was made after the invoice expired', 422);
  }

  return {
    txHash: normalizeTxHash(info.hash || ''),
    type: 'TransferV2Tx',
    sender,
    receiver: invoice.receiver,
    tokenId: invoice.tokenId,
    amount: String(token.value),
    time: info.time,
    height: String(info.height ?? ''),
  };
}

/**
 * Verify a public TBA transfer for an invoice through @ocap/client's getTx.
 * Read-only: this function never signs or sends anything.
 */
export function createTbaPaymentVerifier(payment) {
  let clientPromise;
  async function getClient() {
    if (!clientPromise) {
      clientPromise = (async () => {
        let mod;
        try {
          mod = await import('@ocap/client');
        } catch {
          throw new PaymentError(
            'PAYMENT_CHAIN_CLIENT_MISSING',
            'the TBA verifier needs @ocap/client; run npm install in ArcBlog',
            503,
          );
        }
        const pkg = mod.default ?? mod;
        const GraphQLClient = pkg.default ?? pkg.GraphQLClient ?? pkg;
        if (typeof GraphQLClient !== 'function') {
          throw new PaymentError('PAYMENT_CHAIN_CLIENT_MISSING', '@ocap/client did not export GraphQLClient', 503);
        }
        return new GraphQLClient(payment.chainHost);
      })().catch((error) => {
        clientPromise = undefined;
        throw error;
      });
    }
    return clientPromise;
  }

  return async function verifyPayment(invoice, txHash) {
    const hash = normalizeTxHash(txHash);
    let response;
    try {
      response = await (await getClient()).getTx({ hash });
    } catch (error) {
      if (error instanceof PaymentError) throw error;
      throw new PaymentError('PAYMENT_LOOKUP_FAILED', `could not read the chain transaction: ${error.message}`, 502);
    }
    return inspectTransferTx(response, invoice);
  };
}

export { inspectTransferTx };
