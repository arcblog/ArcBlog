#!/usr/bin/env node
// Portable export of ArcBlog's PUBLIC content, with independent verification.
//
//   node scripts/arcblog-export.mjs export --out ./arcblog-public.export.json [--instance <name>]
//   node scripts/arcblog-export.mjs verify --file ./arcblog-public.export.json
//
// It applies the ArcSpace "data follows the user" principle in the smallest
// useful form: published posts/pages/taxonomy/public node projection can leave
// the node as one self-describing, hashable file. It is NOT ArcSpace, ARCENV1,
// chain anchoring, an encrypted backup, or a full restorable instance snapshot.
// Private roots (drafts, config, grants, media indexes, theme packages) are
// excluded by an allowlist in scripts/lib/portable-export.mjs.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FLAG_SYNTAX_NOTE, parseCliArgs } from './lib/cli-flags.mjs';
import { INSTANCE_ROOT, fail, list, optString, readJson, resolveInstance } from './lib/arc.mjs';
import {
  PORTABLE_EXPORT_SCHEMA,
  PORTABLE_PUBLIC_ROOTS,
  buildPortableExport,
  verifyPortableExport,
} from './lib/portable-export.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP_VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;

function recordsFromInstance(instance) {
  const records = [];
  const walk = (absolute, relative) => {
    for (const entry of list(absolute, instance)) {
      const id = String(entry?.id ?? '').replace(/\/$/, '');
      if (!id) continue;
      const kind = String(entry?.meta?.kind ?? entry?.kind ?? '');
      if (kind === 'fs:dir' || entry?.isDirectory) {
        walk(`${absolute}/${id}`, `${relative}/${id}`);
        continue;
      }
      if (kind && kind !== 'fs:file') continue;
      if (!id.endsWith('.json')) continue;
      const record = readJson(`${absolute}/${id}`, instance);
      if (record?.value) records.push({ path: `${relative}/${id}`, value: record.value });
    }
  };
  for (const root of PORTABLE_PUBLIC_ROOTS) walk(`${INSTANCE_ROOT}/${root}`, root);
  return records;
}

function keysFromInstance(instance) {
  const keys = [];
  for (const entry of list(`${INSTANCE_ROOT}/config/signing-keys`, instance)) {
    const id = String(entry?.id ?? '').replace(/\/$/, '');
    if (!id.endsWith('.json')) continue;
    const value = readJson(`${INSTANCE_ROOT}/config/signing-keys/${id}`, instance)?.value;
    if (value?.did && value?.publicKeyPem) keys.push(value);
  }
  return keys;
}

function commandExport(opts) {
  const out = optString(opts.out).trim();
  if (!out) fail('VALIDATION', '--out <file> is required');
  const instance = resolveInstance(opts);
  const records = recordsFromInstance(instance);
  const verificationKeys = keysFromInstance(instance);
  const bundle = buildPortableExport({
    records,
    verificationKeys,
    generatedAt: new Date().toISOString(),
    source: { appVersion: APP_VERSION, instance: instance || 'default' },
  });
  try {
    writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`);
  } catch (err) {
    fail('RUNTIME_ERROR', `cannot write export to ${out}: ${err.message}`);
  }
  console.log(JSON.stringify({
    ok: true,
    action: 'export',
    out,
    schema: PORTABLE_EXPORT_SCHEMA,
    records: bundle.records.length,
    counts: bundle.counts,
    verificationKeys: bundle.verificationKeys.length,
    root: bundle.manifest.root,
    generatedAt: bundle.generatedAt,
  }, null, 2));
}

function commandVerify(opts) {
  const file = optString(opts.file).trim();
  if (!file) fail('VALIDATION', '--file <file> is required');
  let bundle;
  try {
    bundle = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail('VALIDATION', `cannot read export JSON ${file}: ${err.message}`);
  }
  const verdict = verifyPortableExport(bundle);
  console.log(JSON.stringify({ ...verdict, action: 'verify', file }, null, 2));
  if (!verdict.ok) process.exitCode = 1;
}

function help() {
  console.log(FLAG_SYNTAX_NOTE);
  console.log(`ArcBlog portable public export

Usage:
  node scripts/arcblog-export.mjs export --out <file> [--instance <name>]
  node scripts/arcblog-export.mjs verify --file <file>

Export writes ${PORTABLE_EXPORT_SCHEMA}: canonical JSON records for the public
allowlist (${PORTABLE_PUBLIC_ROOTS.join(', ')}), their SHA-256s, a manifest root,
and the public keys registered for post signatures.

It deliberately EXCLUDES drafts, page-drafts, config, agent grants, media indexes,
theme packages and settings — and never includes node.key / .env.local.
It is a portable integrity bundle, not encryption, chain anchoring, ArcSpace,
Proof-Only availability, or a complete restorable instance backup.

Verify recomputes manifest hashes, post content hashes and enclosed signatures.
Signature keys are copied public keys (TOFU); compare the root/key out of band if
authenticity matters.
`);
}

const args = parseCliArgs(process.argv.slice(2), import.meta.url);
const cmd = args._[0];
try {
  if (!cmd || args.help || cmd === 'help' || cmd === '-h') help();
  else if (cmd === 'export') commandExport(args);
  else if (cmd === 'verify') commandVerify(args);
  else fail('VALIDATION', `unknown command: ${cmd} (use export|verify)`);
} catch (err) {
  console.error(JSON.stringify({ ok: false, code: err.code || 'RUNTIME_ERROR', error: err.message }, null, 2));
  process.exit(1);
}
