// Portable, verifiable export of ArcBlog's PUBLIC content.
//
// This is deliberately not a backup of the whole instance and not an ArcSpace
// implementation. It takes a user's published posts/pages/taxonomy/public node
// projection, writes a self-describing JSON bundle with SHA-256 content
// addresses, and lets a third party verify the bundle without the live node.
//
// Design constraints (from the five 2027 white papers, kept as engineering
// principles, not protocol claims):
// - The bundle never includes drafts, config, grants, media indexes or keys.
// - The manifest is over canonical JSON, not on pretty-printed formatting.
// - A contentHash is recomputed for every published post.
// - contentSignature is checked only against the public keys copied into the
//   archive. Those keys are TOFU: the archive cannot prove the operator's key
//   authenticity by itself; compare the root/key out of band for that.
//
// "Portable" here means: a file you can copy, inspect and verify elsewhere. It
// is not a claim of ArcSpace CID, ARCENV1 encryption, Proof-Only anchoring,
// availability guarantees or a one-click restore.

import { createHash } from 'node:crypto';

import { contentHashFor } from './content-hash.mjs';
import { verifyPostContent } from './content-sign.mjs';

export const PORTABLE_EXPORT_SCHEMA = 'arcblog.portable-export.v1';
export const PORTABLE_ALGORITHM = 'sha256';
export const PORTABLE_PUBLIC_ROOTS = ['posts', 'pages', 'categories', 'heroes', 'node', 'theme-state'];
export const PORTABLE_EXCLUDED_ROOTS = [
  'drafts',
  'page-drafts',
  'config',
  'media',
  'themes',
  'tags',
  'settings',
];

/** True only for relative JSON paths under the public allowlist. */
export function isPortablePublicPath(path) {
  const value = String(path ?? '');
  if (!value.endsWith('.json')) return false;
  if (value.startsWith('/') || value.includes('\\') || value.split('/').includes('..')) return false;
  const [root] = value.split('/');
  return PORTABLE_PUBLIC_ROOTS.includes(root);
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = sortObject(value[key]);
  }
  return out;
}

/** Deterministic JSON (object keys sorted; array order preserved). */
export function canonicalJson(value) {
  return JSON.stringify(sortObject(value));
}

export function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value), 'utf8').digest('hex');
}

function normalizeRecords(records) {
  const byPath = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const path = String(record?.path ?? '').trim();
    if (!isPortablePublicPath(path)) throw new Error(`path is outside the public export allowlist: ${path}`);
    if (byPath.has(path)) throw new Error(`duplicate record path: ${path}`);
    byPath.set(path, record.value);
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, value]) => ({ path, value }));
}

function manifestFor(records, verificationKeys) {
  const entries = records.map((record) => {
    const canonical = canonicalJson(record.value);
    return {
      path: record.path,
      bytes: Buffer.byteLength(canonical, 'utf8'),
      sha256: `sha256:${sha256Hex(canonical)}`,
    };
  });
  const rootPayload = { entries, verificationKeys };
  return {
    algorithm: PORTABLE_ALGORITHM,
    root: `sha256:${sha256Hex(canonicalJson(rootPayload))}`,
    entries,
  };
}

/**
 * Build a deterministic public archive from records read by the caller.
 * Each record is `{path: 'posts/slug.json', value: {...}}`.
 */
export function buildPortableExport({
  records = [],
  verificationKeys = [],
  generatedAt = new Date().toISOString(),
  source = {},
} = {}) {
  const normalizedRecords = normalizeRecords(records);
  const normalizedKeys = (Array.isArray(verificationKeys) ? verificationKeys : [])
    .filter((key) => key && key.did && key.publicKeyPem)
    .map((key) => ({
      did: String(key.did),
      alg: String(key.alg || 'ed25519'),
      publicKeyPem: String(key.publicKeyPem),
      ...(key.label ? { label: String(key.label) } : {}),
      ...(key.createdAt ? { createdAt: String(key.createdAt) } : {}),
      ...(key.updatedAt ? { updatedAt: String(key.updatedAt) } : {}),
    }))
    .sort((a, b) => `${a.did}\u0000${a.publicKeyPem}`.localeCompare(`${b.did}\u0000${b.publicKeyPem}`));
  const counts = {};
  for (const record of normalizedRecords) {
    const root = record.path.split('/')[0];
    counts[root] = (counts[root] ?? 0) + 1;
  }
  return {
    schema: PORTABLE_EXPORT_SCHEMA,
    generatedAt: String(generatedAt),
    source: { app: 'ArcBlog', ...source },
    scope: {
      profile: 'public',
      included: PORTABLE_PUBLIC_ROOTS,
      excluded: PORTABLE_EXCLUDED_ROOTS,
      note: 'No drafts, config, grants, media indexes, private key material or encrypted data are exported.',
    },
    counts,
    verificationKeys: normalizedKeys,
    records: normalizedRecords,
    manifest: manifestFor(normalizedRecords, normalizedKeys),
  };
}

/**
 * Verify bundle structure, the canonical manifest root, per-record hashes,
 * post content hashes and any enclosed post signatures. Never throws on bad
 * input; bad input is a reportable verification result.
 */
export function verifyPortableExport(bundle) {
  const errors = [];
  const warnings = [];
  const checks = {
    schema: false,
    root: false,
    entries: false,
    contentHashes: { checked: 0, valid: 0, invalid: 0, missing: 0 },
    signatures: { present: 0, valid: 0, invalid: 0, unverifiable: 0, unsigned: 0 },
  };

  if (!bundle || typeof bundle !== 'object') {
    return { ok: false, errors: ['export is not an object'], warnings, checks };
  }
  checks.schema = bundle.schema === PORTABLE_EXPORT_SCHEMA;
  if (!checks.schema) errors.push(`schema must be ${PORTABLE_EXPORT_SCHEMA}`);
  if (!Array.isArray(bundle.records)) errors.push('records must be an array');
  if (!Array.isArray(bundle.verificationKeys)) errors.push('verificationKeys must be an array');
  if (!bundle.manifest || !Array.isArray(bundle.manifest.entries)) errors.push('manifest.entries must be an array');
  if (errors.length) return { ok: false, errors, warnings, checks };

  const seenPaths = new Set();
  const values = new Map();
  for (const record of bundle.records) {
    const path = String(record?.path ?? '');
    if (!isPortablePublicPath(path)) errors.push(`record path is outside the public allowlist: ${path}`);
    if (seenPaths.has(path)) errors.push(`duplicate record path: ${path}`);
    seenPaths.add(path);
    values.set(path, record?.value);
  }
  if (values.size !== bundle.records.length) errors.push('record count does not match unique paths');

  const manifestPaths = new Set();
  for (const entry of bundle.manifest.entries) {
    const path = String(entry?.path ?? '');
    if (manifestPaths.has(path)) errors.push(`duplicate manifest path: ${path}`);
    manifestPaths.add(path);
    if (!values.has(path)) errors.push(`manifest entry has no record: ${path}`);
    const actualCanonical = canonicalJson(values.get(path));
    const actualHash = `sha256:${sha256Hex(actualCanonical)}`;
    if (entry.sha256 !== actualHash) errors.push(`sha256 mismatch for ${path}`);
    if (entry.bytes !== Buffer.byteLength(actualCanonical, 'utf8')) errors.push(`byte count mismatch for ${path}`);
  }
  for (const path of values.keys()) {
    if (!manifestPaths.has(path)) errors.push(`record is missing from manifest: ${path}`);
  }
  checks.entries = errors.length === 0;

  const expectedRoot = `sha256:${sha256Hex(canonicalJson({
    entries: bundle.manifest.entries,
    verificationKeys: bundle.verificationKeys,
  }))}`;
  checks.root = bundle.manifest.root === expectedRoot;
  if (!checks.root) errors.push('manifest root mismatch (entries or verificationKeys changed)');
  if (bundle.manifest.algorithm !== PORTABLE_ALGORITHM) errors.push('unsupported manifest algorithm');

  const keysByDid = new Map();
  for (const key of bundle.verificationKeys) {
    if (!key || !key.did || !key.publicKeyPem) continue;
    if (!keysByDid.has(key.did)) keysByDid.set(key.did, []);
    keysByDid.get(key.did).push(String(key.publicKeyPem));
  }

  for (const record of bundle.records) {
    const path = String(record?.path ?? '');
    if (!path.startsWith('posts/')) continue;
    const post = record.value || {};
    const computed = contentHashFor(post);
    const stored = String(post.contentHash ?? '');
    checks.contentHashes.checked += 1;
    if (!stored) {
      checks.contentHashes.missing += 1;
      errors.push(`published post has no contentHash: ${path}`);
    } else if (stored !== computed) {
      checks.contentHashes.invalid += 1;
      errors.push(`post contentHash mismatch: ${path}`);
    } else {
      checks.contentHashes.valid += 1;
    }
    if (!post.contentSignature) {
      checks.signatures.unsigned += 1;
      continue;
    }
    checks.signatures.present += 1;
    const signer = String(post.contentSignature.signerDid ?? '');
    const candidates = keysByDid.get(signer) || [];
    let valid = false;
    for (const pem of candidates) {
      const verdict = verifyPostContent(post, { publicKeyPem: pem, expectedSignerDid: signer });
      if (verdict.ok) {
        valid = true;
        break;
      }
    }
    if (valid) checks.signatures.valid += 1;
    else if (!candidates.length) {
      checks.signatures.unverifiable += 1;
      errors.push(`signature present but no enclosed public key for signer: ${path}`);
    } else {
      checks.signatures.invalid += 1;
      errors.push(`content signature does not verify: ${path}`);
    }
  }
  if (checks.signatures.unsigned > 0) {
    warnings.push(`${checks.signatures.unsigned} published post(s) are unsigned`);
  }

  return { ok: errors.length === 0, errors, warnings, checks };
}
