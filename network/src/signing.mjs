import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { canonicalJson, sha256 } from '../../../ArcBlog-theme/src/protocol.mjs';

function publicKeyFingerprint(publicKeyPem) {
  return `ed25519:${sha256(Buffer.from(publicKeyPem)).slice(0, 32)}`;
}

export function loadOrCreateSigningKey(dataDir) {
  const path = join(dataDir, 'signing-key.pem');
  mkdirSync(dirname(path), { recursive: true });
  let privateKey;
  if (existsSync(path)) {
    privateKey = createPrivateKey(readFileSync(path, 'utf8'));
  } else {
    const pair = generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    writeFileSync(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKey, publicKeyPem, keyId: publicKeyFingerprint(publicKeyPem) };
}

export function signPayload(privateKey, payload) {
  return sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64');
}

export function signingKeyInfo(key) {
  return {
    algorithm: 'Ed25519',
    keyId: key.keyId,
    publicKeyPem: key.publicKeyPem,
    payloadEncoding: 'canonical-json',
    schema: 'arcblog.network.signing-key.v1',
  };
}
