#!/usr/bin/env node
// Installed site-theme lifecycle for ArcBlog.
//
// Theme packages are deliberately installed into their own AFS collection and disabled by
// default. Activation writes an explicit current.json pointer that the browser bridge reads.
// The package itself never overwrites content, pages, or platform settings.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createPublicKey, verify as verifySignature } from 'node:crypto';

import { parseCliArgs, FLAG_SYNTAX_NOTE } from './lib/cli-flags.mjs';
import { list, readJson, writeJson, resolveInstance } from './lib/arc.mjs';
import { canonicalJson, describeTheme, isCompatible, readThemeArchive, sha256 } from '../../ArcBlog-theme/src/protocol.mjs';

const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const THEMES_ROOT = '/instance/app/arcblog/themes';
const STATE_ROOT = '/instance/app/arcblog/theme-state';
const CURRENT = `${STATE_ROOT}/current.json`;
const PREVIOUS = `${STATE_ROOT}/previous.json`;
const INSTALLED_SCHEMA = 'arcblog.installed-theme.v1';
const STATE_SCHEMA = 1;
const INSTALL_INTENT_SCHEMA = 'arcblog.theme-install-intent.v1';
const MARKET_KEY_SCHEMAS = new Set(['arcblog.network.signing-key.v1', 'arcbloghub.signing-key.v1']);

function now() {
  return new Date().toISOString();
}

function out(value) {
  console.log(JSON.stringify(value, null, 2));
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function help() {
  console.log(FLAG_SYNTAX_NOTE);
  console.log(`ArcBlog theme lifecycle — install, inspect and switch a Web Device site theme.

Usage:
  node scripts/arcblog-themes.mjs list [--instance <name>]
  node scripts/arcblog-themes.mjs install --package <theme.tgz> [--activate]
  node scripts/arcblog-themes.mjs install --link <arcblog://theme/install?...> [--activate]
  node scripts/arcblog-themes.mjs use <id>@<version>
  node scripts/arcblog-themes.mjs rollback
  node scripts/arcblog-themes.mjs status

Commands:
  list       List installed theme versions from /instance/app/arcblog/themes
  install    Verify a local archive or a market install intent, save it under the admin theme store
  use        Activate one installed version for this site (writes current.json, keeps previous.json)
  rollback   Swap current and previous
  status     Show the active theme and installed versions

Flags:
  --package <path>   Local .tgz produced by ArcBlog-theme build
  --link <url>       arcblog://theme/install?market=<http-url>&intent=<id>
  --market-key <id>  Pin the marketplace Ed25519 key id when installing from a link
  --activate         Activate immediately after a successful install
  --instance <name>  ARC instance name (global flag)

The bridge only reads current.json; it never reads the admin-only theme library. The link is an
intent, not node authorization. For a market link this CLI verifies the marketplace Ed25519
signature (and optionally pins its key id), but it does not verify a chain-purchase credential
and never moves real funds; treat it as a local development flow.
`);
}

function parseLink(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('VALIDATION', 'install link is not a valid URL');
  }
  if (url.protocol !== 'arcblog:' || url.hostname !== 'theme' || url.pathname !== '/install') {
    fail('VALIDATION', 'install link must be arcblog://theme/install?market=...&intent=...');
  }
  const marketRaw = url.searchParams.get('market');
  const intentId = url.searchParams.get('intent');
  if (!marketRaw || !intentId) fail('VALIDATION', 'install link is missing market or intent');
  let market;
  try {
    market = new URL(marketRaw);
  } catch {
    fail('VALIDATION', 'market URL is invalid');
  }
  if (!['http:', 'https:'].includes(market.protocol)) fail('VALIDATION', 'market URL must use http or https');
  if (market.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(market.hostname)) {
    fail('VALIDATION', 'non-local market links must use https');
  }
  return { market: market.href.replace(/\/$/, ''), intentId };
}

async function fetchChecked(url, as = 'buffer') {
  let response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    fail('RUNTIME_ERROR', `cannot fetch ${url}: ${error.message}`);
  }
  if (!response.ok) fail('RUNTIME_ERROR', `GET ${url} answered HTTP ${response.status}`);
  if (as === 'json') return response.json();
  return Buffer.from(await response.arrayBuffer());
}

function verifyIntentSignature(intent, keyInfo, expectedKeyId) {
  if (!keyInfo || !MARKET_KEY_SCHEMAS.has(keyInfo.schema) || keyInfo.algorithm !== 'Ed25519') {
    fail('VALIDATION', 'marketplace signing key metadata is missing or unsupported');
  }
  const expectedFingerprint = `ed25519:${sha256(Buffer.from(String(keyInfo.publicKeyPem || ''))).slice(0, 32)}`;
  if (keyInfo.keyId !== expectedFingerprint) fail('VALIDATION', 'marketplace key id does not match its public key');
  if (expectedKeyId && expectedKeyId !== keyInfo.keyId) {
    fail('VALIDATION', `marketplace key mismatch: pinned ${expectedKeyId}, received ${keyInfo.keyId}`);
  }
  const signature = intent.signature;
  if (!signature || signature.algorithm !== 'Ed25519' || signature.keyId !== keyInfo.keyId || typeof signature.value !== 'string') {
    fail('VALIDATION', 'install intent is missing a valid Ed25519 signature');
  }
  const { signature: _ignored, ...payload } = intent;
  let key;
  try {
    key = createPublicKey(keyInfo.publicKeyPem);
  } catch {
    fail('VALIDATION', 'marketplace public key cannot be parsed');
  }
  let valid = false;
  try {
    valid = verifySignature(null, Buffer.from(canonicalJson(payload)), key, Buffer.from(signature.value, 'base64'));
  } catch {
    valid = false;
  }
  if (!valid) fail('VALIDATION', 'install intent signature verification failed');
  return { keyId: keyInfo.keyId, pinned: Boolean(expectedKeyId) };
}

async function fromLink(rawLink, expectedKeyId = '') {
  const { market, intentId } = parseLink(rawLink);
  const intent = await fetchChecked(`${market}/api/install-intents/${encodeURIComponent(intentId)}`, 'json');
  if (intent.schema !== INSTALL_INTENT_SCHEMA) fail('VALIDATION', `unsupported install intent schema: ${intent.schema}`);
  if (!intent.theme || !intent.theme.id || !intent.theme.version) fail('VALIDATION', 'install intent has no theme reference');
  if (intent.expiresAt && Date.parse(intent.expiresAt) <= Date.now()) fail('VALIDATION', 'install intent has expired');
  if (intent.intentId !== intentId) fail('VALIDATION', 'install intent id does not match the link');
  const keyInfo = await fetchChecked(`${market}/api/signing-key`, 'json');
  const signature = verifyIntentSignature(intent, keyInfo, expectedKeyId);
  let packageUrl;
  try {
    packageUrl = new URL(intent.packageUrl, market);
  } catch {
    fail('VALIDATION', 'install intent has an invalid package URL');
  }
  if (packageUrl.origin !== new URL(market).origin) fail('VALIDATION', 'package URL must stay on the market origin');
  const buffer = await fetchChecked(packageUrl.href, 'buffer');
  if (!intent.theme.sha256 || sha256(buffer) !== intent.theme.sha256) fail('VALIDATION', 'package digest does not match install intent');
  return {
    buffer,
    source: {
      kind: 'market',
      market,
      intentId,
      orderId: intent.orderId || null,
      buyerDid: intent.buyerDid || null,
      license: intent.license || { kind: 'demo' },
      signatureVerified: true,
      signatureKeyId: signature.keyId,
      signatureKeyPinned: signature.pinned,
    },
  };
}

function fromPackage(path) {
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    fail('VALIDATION', `cannot read theme package: ${error.message}`);
  }
  return { buffer, source: { kind: 'file', filename: basename(path) } };
}

function verify(buffer) {
  const parsed = readThemeArchive(buffer);
  if (!parsed.ok) fail('VALIDATION', `invalid theme package:\n- ${parsed.errors.join('\n- ')}`);
  if (!isCompatible(parsed.manifest.compatibility.arcblog, APP_VERSION)) {
    fail('VALIDATION', `theme ${parsed.manifest.id}@${parsed.manifest.version} requires arcblog ${parsed.manifest.compatibility.arcblog}; this site is ${APP_VERSION}`);
  }
  return parsed;
}

function storedTheme(parsed) {
  const m = parsed.manifest;
  return {
    schema: INSTALLED_SCHEMA,
    integrity: parsed.sha256,
    installedAt: now(),
    theme: {
      id: m.id,
      version: m.version,
      name: m.name,
      description: m.description,
      kind: m.kind,
      author: m.author,
      license: m.license,
      manifest: describeTheme(m),
      css: parsed.css,
      tokens: parsed.tokens,
    },
  };
}

function installedPath(id, version) {
  if (!/^[a-z0-9-]+$/.test(id) || !/^\d+\.\d+\.\d+$/.test(version)) fail('VALIDATION', 'invalid theme id/version');
  return `${THEMES_ROOT}/${id}/${version}.json`;
}

function summary(record) {
  if (!record) return null;
  const t = record.theme || record;
  return {
    id: t.id,
    version: t.version,
    name: t.name,
    kind: t.kind,
    integrity: record.integrity || null,
    updatedAt: record.updatedAt || record.installedAt || null,
  };
}

function installedList(instance) {
  const found = [];
  const groups = list(THEMES_ROOT, instance);
  for (const group of groups) {
    if (!group?.path) continue;
    for (const file of list(group.path, instance)) {
      if (!file?.path || !file.path.endsWith('.json')) continue;
      const rec = readJson(file.path, instance);
      if (rec?.value) found.push(summary(rec.value));
    }
  }
  return found.sort((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`));
}

function installSource({ buffer, source, instance }) {
  const parsed = verify(buffer);
  const m = parsed.manifest;
  const path = installedPath(m.id, m.version);
  const existing = readJson(path, instance);
  if (existing && existing.value.integrity !== parsed.sha256) {
    fail('CONFLICT', `theme ${m.id}@${m.version} is already installed with different bytes`);
  }
  if (!existing) {
    const record = storedTheme(parsed);
    record.source = source;
    writeJson(path, record, instance);
    return { record: record, installed: true };
  }
  return { record: existing.value, installed: false };
}

function activateRecord(record, instance) {
  const current = readJson(CURRENT, instance);
  const previous = readJson(PREVIOUS, instance);
  if (current?.value?.theme?.id === record.theme.id && current.value.theme.version === record.theme.version) {
    return { unchanged: true };
  }
  if (current?.value) writeJson(PREVIOUS, current.value, instance, previous?.ifMatch);
  const state = {
    v: STATE_SCHEMA,
    updatedAt: now(),
    theme: record.theme,
    integrity: record.integrity || null,
    source: record.source ? { kind: record.source.kind, intentId: record.source.intentId || null } : null,
  };
  writeJson(CURRENT, state, instance, current?.ifMatch);
  return { unchanged: false };
}

function activate(id, version, instance) {
  const rec = readJson(installedPath(id, version), instance);
  if (!rec) fail('NOT_FOUND', `theme ${id}@${version} is not installed`);
  activateRecord(rec.value, instance);
  return rec.value;
}

function helpFlag(args) {
  return args.help || args._[0] === 'help' || args._[0] === '--help';
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2), import.meta.url);
  if (helpFlag(args) || !args._[0]) return help();
  const instance = resolveInstance(args);
  const command = args._[0];

  if (command === 'list') return out({ ok: true, installed: installedList(instance) });

  if (command === 'status') {
    const current = readJson(CURRENT, instance)?.value || null;
    const previous = readJson(PREVIOUS, instance)?.value || null;
    return out({
      ok: true,
      appVersion: APP_VERSION,
      current: summary(current),
      previous: summary(previous),
      installed: installedList(instance),
    });
  }

  if (command === 'install') {
    if (!!args.package === !!args.link) fail('VALIDATION', 'pass exactly one of --package or --link');
    const source = args.link ? await fromLink(String(args.link), String(args['market-key'] || '')) : fromPackage(String(args.package));
    const result = installSource({ ...source, instance });
    if (args.activate) activate(result.record.theme.id, result.record.theme.version, instance);
    return out({
      ok: true,
      action: 'install',
      installed: result.installed,
      activated: !!args.activate,
      theme: summary(result.record),
      source: result.record.source?.kind || null,
      signatureVerified: args.link ? true : undefined,
    });
  }

  if (command === 'use') {
    const spec = args._[1];
    if (!spec || !spec.includes('@')) fail('VALIDATION', 'usage: use <id>@<version>');
    const at = spec.lastIndexOf('@');
    const record = activate(spec.slice(0, at), spec.slice(at + 1), instance);
    return out({ ok: true, action: 'activate', theme: summary(record) });
  }

  if (command === 'rollback') {
    const current = readJson(CURRENT, instance);
    const previous = readJson(PREVIOUS, instance);
    if (!current?.value || !previous?.value) fail('VALIDATION', 'no previous theme to roll back to');
    writeJson(CURRENT, previous.value, instance, current.ifMatch);
    writeJson(PREVIOUS, current.value, instance, previous.ifMatch);
    return out({ ok: true, action: 'rollback', theme: summary(previous.value) });
  }

  fail('VALIDATION', `unknown command: ${command} (try --help)`);
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || 'RUNTIME_ERROR', error: error.message }, null, 2));
  process.exitCode = 1;
}
