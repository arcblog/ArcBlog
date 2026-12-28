// Content provenance: sign and verify a published record (spec §65–§67).
//
// The content hash (§66) answers "did the bytes change?"; the signature answers
// "who vouched for these bytes, and for which version?". Both are needed:
//
//   publish → contentHash = sha256(content fields)         (§66)
//           → contentSignature = ed25519(contentHash, slug, authorDid, version)
//
// The signed payload deliberately includes `authorDid` (the authorship claim)
// and `version` (which revision was signed), so a re-published edit invalidates
// the old signature instead of silently carrying it forward.
// If signerDid is a did:abt, the enclosing Ed25519 public key must derive that
// same account DID; this is a key-ownership check, not a login/credential.
//
// Key handling mirrors the Hub-attribution model (§30–§33): a private key is a
// secret and lives in a local file (0600), never in AFS. The matching **public**
// key is registered under `config/signing-keys/<didHash>.json` so the operator
// can verify later without keeping the file around; verifying someone else's
// signature still needs their public key out of band (trust on first use).

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { fromPublicKey as walletFromPublicKey } from '@ocap/wallet';

import { INSTANCE_ROOT, ensure, fail, nowIso, readJson, writeJson } from './arc.mjs';
import { didHash } from './attribution.mjs';

export const SIGNING_KEYS_DIR = `${INSTANCE_ROOT}/config/signing-keys`;
export const SIGNATURE_ALG = 'ed25519';

function str(value) {
  if (value === undefined || value === null || value === true || value === false) return '';
  return String(value).trim();
}

/** Path of the registered public key for a signing DID. */
export function signingKeyPath(did) {
  return `${SIGNING_KEYS_DIR}/${didHash(did)}.json`;
}

/**
 * Derive the ArcBlock did:abt account address from an Ed25519 PEM public key.
 * This is only a local key-ownership check: Tier-1 style key binding, NOT an
 * ARC login, delegation, credential or current-key-status proof. Returns ''
 * when the key is not an Ed25519 public key that the installed SDK can parse.
 */
export function didFromSigningPublicKey(publicKeyPem) {
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return '';
    const der = key.export({ type: 'spki', format: 'der' });
    if (der.length < 32) return '';
    return walletFromPublicKey(der.subarray(-32)).toDid();
  } catch {
    return '';
  }
}

/**
 * Check whether a signer's did:abt claim is cryptographically bound to the
 * enclosing Ed25519 public key. Other DID methods are left "not applicable":
 * this helper must not claim to resolve did:key/did:web or current DID state.
 */
export function signingKeyDidBinding(publicKeyPem, signerDid) {
  const did = str(signerDid);
  if (!did.startsWith('did:abt:')) return { applicable: false, ok: null, derivedDid: '' };
  const derivedDid = didFromSigningPublicKey(publicKeyPem);
  return { applicable: true, ok: derivedDid === did, derivedDid };
}

/**
 * Canonical payload covered by a content signature (spec §66/§67).
 * Fixed key order; anything not listed is not signed.
 */
export function contentSigningPayload(post = {}) {
  return JSON.stringify({
    authorDid: str(post.authorDid),
    contentHash: str(post.contentHash),
    slug: str(post.slug),
    version: Number(post.version || 0),
  });
}

/** Validate a stored signature block (shape only, not the cryptography). */
export function validateContentSignature(block) {
  const issues = [];
  if (!block || typeof block !== 'object') return ['contentSignature must be an object'];
  if (str(block.alg) !== SIGNATURE_ALG) issues.push(`alg must be ${SIGNATURE_ALG}`);
  if (!str(block.signerDid)) issues.push('signerDid is required');
  if (!str(block.signedAt)) issues.push('signedAt is required');
  if (!str(block.signature)) issues.push('signature is required');
  return issues;
}

/**
 * Sign a built post record. Returns `{signature, publicKeyPem}` — the caller
 * stores the first in the post and registers the second for later verification.
 */
export function signPostContent(post, { privateKeyPem, signerDid, now = nowIso() } = {}) {
  const did = str(signerDid) || str(post?.authorDid);
  ensure(did, 'signerDid (or authorDid) is required to sign content');
  ensure(str(post?.contentHash), 'contentHash is required before signing (build the record first)');
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    fail('VALIDATION', 'signing key is not a readable PEM private key');
  }
  const signature = sign(null, Buffer.from(contentSigningPayload(post)), key).toString('base64');
  const publicKeyPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
  return { signature: { alg: SIGNATURE_ALG, signerDid: did, signedAt: now, signature }, publicKeyPem };
}

/**
 * Verify a signed post. Returns `{ok, reason, checks}` — never throws, because
 * "invalid proof" is a result the caller reports (spec §33/§67).
 */
export function verifyPostContent(post = {}, { publicKeyPem, expectedSignerDid = '' } = {}) {
  const checks = { signed: false, signerMatches: null, signatureValid: null, didBinding: null };
  const block = post.contentSignature;
  const issues = validateContentSignature(block);
  if (issues.length) return { ok: false, reason: issues.join('; '), checks };
  checks.signed = true;

  const expected = str(expectedSignerDid);
  if (expected) {
    checks.signerMatches = str(block.signerDid) === expected;
    if (!checks.signerMatches) {
      return { ok: false, reason: `signature was made by ${block.signerDid}, not ${expected}`, checks };
    }
  }
  if (!str(publicKeyPem)) return { ok: false, reason: 'no public key supplied', checks };

  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    return { ok: false, reason: 'public key is not a readable PEM public key', checks };
  }
  const binding = signingKeyDidBinding(publicKeyPem, block.signerDid);
  checks.didBinding = binding.applicable ? (binding.ok ? 'verified' : 'mismatch') : 'not-applicable';
  if (binding.applicable && !binding.ok) {
    return {
      ok: false,
      reason: `public key controls ${binding.derivedDid || 'no did:abt identity'}, not ${block.signerDid}`,
      checks,
    };
  }
  let valid = false;
  try {
    valid = verify(null, Buffer.from(contentSigningPayload(post)), key, Buffer.from(str(block.signature), 'base64'));
  } catch {
    valid = false;
  }
  checks.signatureValid = valid;
  if (!valid) return { ok: false, reason: 'signature does not match the signed payload', checks };
  return { ok: true, reason: '', checks };
}

/** Register (or refresh) the public key for a signing DID under config/. */
export function putSigningKey({ did, publicKeyPem, label = '' }, instance, { now = nowIso() } = {}) {
  const id = str(did);
  ensure(id, 'signing key needs a DID');
  ensure(str(publicKeyPem), 'signing key needs a publicKeyPem');
  const path = signingKeyPath(id);
  const existing = readJson(path, instance)?.value || null;
  const record = {
    did: id,
    alg: SIGNATURE_ALG,
    publicKeyPem: String(publicKeyPem),
    label: str(label) || existing?.label || '',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  writeJson(path, record, instance);
  return { path, record };
}

/** Read the registered public key for a signing DID (null when unknown). */
export function getSigningKey(did, instance) {
  if (!str(did)) return null;
  return readJson(signingKeyPath(did), instance)?.value || null;
}
