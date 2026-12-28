#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MarketStore } from '../src/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dataDir = process.env.ARCBLOG_NETWORK_DATA_DIR || join(homedir(), '.arcblog', 'network');
mkdirSync(dataDir, { recursive: true });
const store = new MarketStore({
  dataDir,
  seedDir: join(root, '../../ArcBlog-theme/dist'),
  seedPrices: { login: 0, magazine: 29, newsroom: 19 },
});
console.log(JSON.stringify({ ok: true, dataDir, themes: store.listThemes().map((x) => `${x.id}@${x.version}`) }, null, 2));
