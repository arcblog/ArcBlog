// Fast checks for the portable public export and DID-bound content signatures.
// They are pure (no ARC daemon, no writes): temp-free fixtures only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { contentHashFor } from './lib/content-hash.mjs';
import { generateKeyPair } from './lib/attribution.mjs';
import {
  contentSigningPayload,
  didFromSigningPublicKey,
  signPostContent,
  verifyPostContent,
} from './lib/content-sign.mjs';
import {
  PORTABLE_EXPORT_SCHEMA,
  PORTABLE_PUBLIC_ROOTS,
  buildPortableExport,
  canonicalJson,
  isPortablePublicPath,
  verifyPortableExport,
} from './lib/portable-export.mjs';

function base(overrides = {}) {
  const post = {
    slug: 'portable-post',
    title: 'Portable Post',
    body: 'hello',
    summary: '',
    category: 'technology',
    tags: ['one', 'two'],
    authorDid: 'did:key:zPortableAuthor',
    version: 1,
    ...overrides,
  };
  return { ...post, contentHash: contentHashFor(post) };
}

test('public export allowlist excludes drafts, config, media and path escapes', () => {
  assert.equal(PORTABLE_PUBLIC_ROOTS.includes('posts'), true);
  assert.equal(isPortablePublicPath('posts/a.json'), true);
  assert.equal(isPortablePublicPath('posts/nested/a.json'), true);
  assert.equal(isPortablePublicPath('../posts/a.json'), false);
  assert.equal(isPortablePublicPath('drafts/a.json'), false);
  assert.equal(isPortablePublicPath('config/agent-grants/a.json'), false);
  assert.equal(isPortablePublicPath('media/a.png'), false);
  assert.equal(isPortablePublicPath('/posts/a.json'), false);
  assert.equal(isPortablePublicPath('posts/a.json.bak'), false);
});

test('portable export is deterministic, verifies, and detects record/manifest/content tampering', () => {
  const post = base();
  const records = [
    { path: 'posts/portable-post.json', value: post },
    { path: 'categories/technology.json', value: { slug: 'technology', name: 'Technology' } },
  ];
  const bundle = buildPortableExport({
    records,
    generatedAt: '2026-12-28T00:00:00.000Z',
    source: { appVersion: 'test', instance: 'fixture' },
  });
  assert.equal(bundle.schema, PORTABLE_EXPORT_SCHEMA);
  assert.deepEqual(bundle.counts, { posts: 1, categories: 1 });
  assert.equal(bundle.manifest.entries.length, 2);
  assert.equal(bundle.manifest.entries[0].path, 'categories/technology.json');
  assert.match(bundle.manifest.root, /^sha256:[0-9a-f]{64}$/);

  const okay = verifyPortableExport(bundle);
  assert.equal(okay.ok, true, okay.errors.join('; '));
  assert.equal(okay.checks.contentHashes.valid, 1);
  assert.equal(okay.checks.signatures.unsigned, 1);

  // Same records in a different input order produce the same root and manifest.
  const same = buildPortableExport({ records: [...records].reverse(), generatedAt: '2027-01-01T00:00:00.000Z' });
  assert.equal(same.manifest.root, bundle.manifest.root);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');

  const tampered = structuredClone(bundle);
  tampered.records[0].value.body = 'changed';
  const bad = verifyPortableExport(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((error) => error.startsWith('sha256 mismatch for')));

  const rootOnly = structuredClone(bundle);
  rootOnly.manifest.entries[0].sha256 = `sha256:${'0'.repeat(64)}`;
  const rootBad = verifyPortableExport(rootOnly);
  assert.equal(rootBad.ok, false);
  assert.ok(rootBad.errors.some((error) => error.includes('manifest root mismatch')));

  const wrongHash = base({ body: 'different' });
  wrongHash.contentHash = 'sha256:' + '0'.repeat(64);
  const wrong = verifyPortableExport(buildPortableExport({ records: [{ path: 'posts/x.json', value: wrongHash }] }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.checks.contentHashes.invalid, 1);
  assert.ok(wrong.errors.some((error) => /contentHash mismatch/.test(error)));

  assert.throws(
    () => buildPortableExport({ records: [{ path: 'drafts/x.json', value: {} }] }),
    /outside the public export allowlist/,
  );
  assert.throws(
    () => buildPortableExport({ records: [{ path: 'posts/x.json', value: {} }, { path: 'posts/x.json', value: {} }] }),
    /duplicate record path/,
  );
});

test('portable export verifies enclosed Ed25519 signatures, and rejects invalid or unverifiable ones', () => {
  const keys = generateKeyPair();
  const unsigned = base();
  const { signature, publicKeyPem } = signPostContent(unsigned, {
    privateKeyPem: keys.privateKeyPem,
    signerDid: unsigned.authorDid,
  });
  const signed = { ...unsigned, contentSignature: signature };
  const keyRecord = { did: unsigned.authorDid, alg: 'ed25519', publicKeyPem };
  const bundle = buildPortableExport({
    records: [{ path: 'posts/portable-post.json', value: signed }],
    verificationKeys: [keyRecord],
  });
  const okay = verifyPortableExport(bundle);
  assert.equal(okay.ok, true, okay.errors.join('; '));
  assert.equal(okay.checks.signatures.valid, 1);
  assert.equal(okay.checks.signatures.invalid, 0);

  const tampered = structuredClone(bundle);
  tampered.records[0].value.contentSignature.signature = Buffer.alloc(64).toString('base64');
  // Rebuild the manifest over the tampered record so only the signature check can catch it.
  const tamperedBundle = buildPortableExport({
    records: tampered.records,
    verificationKeys: tampered.verificationKeys,
  });
  const invalid = verifyPortableExport(tamperedBundle);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.checks.signatures.invalid, 1);
  assert.ok(invalid.errors.some((error) => /content signature does not verify/.test(error)));

  const noKey = verifyPortableExport(buildPortableExport({ records: [{ path: 'posts/portable-post.json', value: signed }] }));
  assert.equal(noKey.ok, false);
  assert.equal(noKey.checks.signatures.unverifiable, 1);
  assert.ok(noKey.errors.some((error) => /no enclosed public key/.test(error)));
});

test('did:abt signer must be controlled by the same Ed25519 key; did:key labels stay unbound', () => {
  const keys = generateKeyPair();
  const other = generateKeyPair();
  const did = didFromSigningPublicKey(keys.publicKeyPem);
  assert.match(did, /^did:abt:z/);
  assert.notEqual(didFromSigningPublicKey(other.publicKeyPem), did);

  const post = { ...base({ authorDid: did }), contentHash: '' };
  post.contentHash = contentHashFor(post);
  const { signature, publicKeyPem } = signPostContent(post, { privateKeyPem: keys.privateKeyPem, signerDid: did });
  const signed = { ...post, contentSignature: signature };
  const good = verifyPostContent(signed, { publicKeyPem, expectedSignerDid: did });
  assert.equal(good.ok, true, good.reason);
  assert.equal(good.checks.didBinding, 'verified');

  const wrongSigner = { ...signed, contentSignature: { ...signature, signerDid: didFromSigningPublicKey(other.publicKeyPem) } };
  const wrong = verifyPostContent(wrongSigner, { publicKeyPem });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.checks.didBinding, 'mismatch');
  assert.match(wrong.reason, /public key controls did:abt:/);

  const labelPost = base();
  const label = signPostContent(labelPost, { privateKeyPem: keys.privateKeyPem, signerDid: labelPost.authorDid });
  const legacy = verifyPostContent({ ...labelPost, contentSignature: label.signature }, { publicKeyPem: label.publicKeyPem });
  assert.equal(legacy.ok, true, legacy.reason);
  assert.equal(legacy.checks.didBinding, 'not-applicable');
  assert.equal(contentSigningPayload(labelPost).includes('didBinding'), false);
});
