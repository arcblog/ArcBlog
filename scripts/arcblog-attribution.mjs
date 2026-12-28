#!/usr/bin/env node
// ArcBlog key generation (spec §67 content signing).
//
//   keygen --out <file>   generate an Ed25519 key pair
//
// `keygen` writes the private key to a local file with mode 0600; private keys
// are secrets and never stored in AFS. The public key is printed to stdout.
// This is the key-generation entry for content signing
// (`arcblog-lifecycle.mjs publish --sign-key`, verified by `arcblog-verify.mjs`).
//
// ENG-13 (DEF-12): the Hub attribution subcommands (sign/trust/trusted/verify/
// attributions, spec §30–§33) are deleted — the Hub surface is gone, and the
// content-signing path never depended on them.

import { createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { ensure, fail, optString } from './lib/arc.mjs';
import { FLAG_SYNTAX_NOTE, parseCliArgs } from './lib/cli-flags.mjs';
import { generateKeyPair } from './lib/attribution.mjs';
import { didFromSigningPublicKey } from './lib/content-sign.mjs';

function commandKeygen(opts) {
  const out = optString(opts.out).trim();
  ensure(out, '--out <file> is required (the private key is never stored in AFS)');
  const pair = generateKeyPair();
  writeFileSync(out, pair.privateKeyPem, { mode: 0o600 });
  const did = didFromSigningPublicKey(pair.publicKeyPem);
  console.log(
    JSON.stringify({ ok: true, action: 'keygen', privateKeyPath: out, publicKeyPem: pair.publicKeyPem, did }, null, 2),
  );
}

function commandDid(opts) {
  const file = optString(opts.key).trim();
  ensure(file, '--key <pem-file> is required');
  let pem;
  try {
    pem = readFileSync(file, 'utf8');
  } catch {
    fail('VALIDATION', `cannot read --key file: ${file}`);
  }
  let publicPem;
  try {
    publicPem = createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    fail('VALIDATION', '--key file is not a readable Ed25519 PEM key (public or private)');
  }
  const did = didFromSigningPublicKey(publicPem);
  ensure(did, 'cannot derive an ArcBlock did:abt from this key (Ed25519 required)');
  console.log(JSON.stringify({ ok: true, action: 'did', key: file, did }, null, 2));
}

function help() {
  console.log(FLAG_SYNTAX_NOTE);
  console.log(`ArcBlog key generation (spec §67 content signing)

Usage:
  node scripts/arcblog-attribution.mjs keygen --out <private-key-file>
  node scripts/arcblog-attribution.mjs did --key <pem-file>

Ed25519 via node:crypto (no dependencies). The private key is written to
--out with mode 0600 and never stored in AFS; the public key is printed to
stdout. Content signatures made with this key are checked by
\`node scripts/arcblog-verify.mjs content --slug <slug>\`.

\`did\` derives the did:abt account address controlled by an Ed25519 public or
private PEM key. Use it with \`publish --signer-did\` / \`--author-did\` to get
cryptographic key ownership verification (not a DID Connect login).
`);
}

(function main() {
  const args = parseCliArgs(process.argv.slice(2), import.meta.url);
  const [cmd] = args._;
  try {
    if (!cmd || args.help || cmd === 'help' || cmd === '-h') return help();
    if (cmd === 'keygen') return commandKeygen(args);
    if (cmd === 'did') return commandDid(args);
    fail('VALIDATION', `unknown command: ${cmd}`);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, code: err.code || 'RUNTIME_ERROR', error: err.message }, null, 2));
    process.exit(1);
  }
})();
