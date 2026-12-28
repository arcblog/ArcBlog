import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMarketplace } from '../network/src/server.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** A tiny fake ArcBlog exposing only the AFS-RPC data plane Hub is allowed to call. */
async function fakeArcBlog() {
  const posts = [
    {
      title: 'A public field note', slug: 'field-note', summary: 'A public summary',
      body: '## A public heading\n\nSome **markdown** body.', tags: ['field', 'notes'],
      category: 'life', authorName: 'Ada', authorDid: 'did:key:zAda',
      publishedAt: '2026-12-26T08:00:00.000Z', status: 'published', visibility: 'public',
      contentHash: 'sha256:one',
    },
    {
      title: 'A private draft must not be exposed', slug: 'secret-draft', summary: 'secret',
      body: 'secret body', tags: [], category: 'life', publishedAt: '2026-12-25T08:00:00.000Z',
      status: 'draft', visibility: 'private', contentHash: 'sha256:two',
    },
  ];
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/afs/rpc') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push(call);
    res.setHeader('content-type', 'application/json');
    if (call.path === '/instance/app/arcblog/drafts' || call.path === '/instance/app/arcblog/config') {
      res.end(JSON.stringify({ ok: false, code: 'AFS_FORBIDDEN', error: 'role guest is below readRole admin' }));
      return;
    }
    if (call.type === 'stat') {
      res.end(JSON.stringify({ ok: true, data: { meta: { accessMode: 'readonly', capabilities: ['list', 'read', 'stat'] } } }));
      return;
    }
    if (call.type === 'list' && call.path === '/instance/app/arcblog/posts') {
      res.end(JSON.stringify({
        ok: true,
        data: posts.map((post) => ({
          id: `${post.slug}.json`,
          path: `/instance/app/arcblog/posts/${post.slug}.json`,
          updatedAt: post.publishedAt,
        })),
        total: posts.length,
      }));
      return;
    }
    if (call.type === 'read' && call.path.startsWith('/instance/app/arcblog/posts/')) {
      const slug = call.path.split('/').pop().replace(/\.json$/, '');
      const post = posts.find((p) => p.slug === slug);
      if (!post) {
        res.end(JSON.stringify({ ok: false, code: 'AFS_NOT_FOUND', error: 'Path not found' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, data: { content: JSON.stringify(post) } }));
      return;
    }
    res.end(JSON.stringify({ ok: false, code: 'AFS_UNSUPPORTED', error: 'not supported by fixture' }));
  });
  return { server, calls, port: await listen(server), close: () => new Promise((resolve) => server.close(resolve)) };
}

test('ArcBlog Network reads only public ArcBlog posts via guest AFS RPC, with source attribution and outbound link', async () => {
  const fake = await fakeArcBlog();
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-content-'));
  const app = createMarketplace({
    dataDir: join(root, 'data'),
    seedDir: null,
    contentSources: [{
      id: 'field-blog', label: 'Field Blog', baseUrl: `http://127.0.0.1:${fake.port}`,
      publicUrl: 'http://blog.example.test', blocklet: 'arcblog',
    }],
  });
  const { port } = await app.listen(0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const feed = await (await fetch(`${base}/api/content`)).json();
    assert.equal(feed.total, 1, 'only published + public article is surfaced');
    assert.equal(feed.sources[0].status, 'ok');
    assert.equal(feed.sources[0].count, 1);
    assert.equal(feed.items[0].title, 'A public field note');
    assert.equal(feed.items[0].sourceLabel, 'Field Blog');
    assert.equal(feed.items[0].url, 'http://blog.example.test/posts/field-note');
    assert.equal(feed.sources[0].publicUrl, 'http://blog.example.test');
    assert.equal(feed.items[0].author.name, 'Ada');
    assert.match(feed.items[0].excerpt, /The public summary|A public summary/);
    assert.equal(feed.items[0].body, undefined, 'ArcBlog Network does not copy the full article body');
    assert.equal(feed.items.some((item) => item.slug === 'secret-draft'), false);
    assert.deepEqual(fake.calls.map((call) => call.type), ['stat', 'list', 'read', 'read']);
    for (const call of fake.calls) {
      assert.equal(call.blocklet, 'arcblog');
      assert.match(call.path, /^\/instance\/app\/arcblog\/posts/);
    }
    const refs = await (await fetch(`${base}/api/sources`)).json();
    assert.deepEqual(refs.sources.map((source) => source.id), ['field-blog']);
  } finally {
    await app.close();
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ArcBlog Network registers a content source only after a successful read and can remove it', async () => {
  const fake = await fakeArcBlog();
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-sources-'));
  const app = createMarketplace({ dataDir: join(root, 'data'), seedDir: null });
  const { port } = await app.listen(0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const source = { id: 'new-blog', label: 'New Blog', baseUrl: `http://127.0.0.1:${fake.port}`, blocklet: 'arcblog' };
    const added = await fetch(`${base}/api/sources`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(source) });
    assert.equal(added.status, 201);
    assert.equal((await added.json()).source.id, 'new-blog');
    assert.equal((await (await fetch(`${base}/api/content`)).json()).total, 1);

    const bad = await fetch(`${base}/api/sources`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...source, id: 'bad-blog', baseUrl: 'http://127.0.0.1:9' }),
    });
    assert.equal(bad.status, 422, 'unreachable sources are not saved');
    assert.equal((await (await fetch(`${base}/api/sources`)).json()).sources.length, 1);

    const removed = await fetch(`${base}/api/sources/new-blog`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const empty = await (await fetch(`${base}/api/content?refresh=1`)).json();
    assert.equal(empty.total, 0);
    assert.equal(empty.sources.length, 0);
  } finally {
    await app.close();
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('one unreachable source is isolated and the remaining public content still renders', async () => {
  const fake = await fakeArcBlog();
  const root = mkdtempSync(join(tmpdir(), 'arcblog.network-partial-content-'));
  const app = createMarketplace({
    dataDir: join(root, 'data'),
    seedDir: null,
    contentSources: [
      { id: 'working-blog', label: 'Working Blog', baseUrl: `http://127.0.0.1:${fake.port}`, blocklet: 'arcblog' },
      { id: 'down-blog', label: 'Down Blog', baseUrl: 'http://127.0.0.1:9', blocklet: 'arcblog' },
    ],
  });
  const { port } = await app.listen(0);
  try {
    const feed = await (await fetch(`http://127.0.0.1:${port}/api/content`)).json();
    assert.equal(feed.total, 1);
    assert.deepEqual(feed.sources.map((source) => [source.id, source.status]), [['working-blog', 'ok'], ['down-blog', 'error']]);
    assert.match(feed.sources[1].error, /unreachable|fetch failed|ECONNREFUSED/i);
    assert.equal(feed.items[0].sourceId, 'working-blog');
  } finally {
    await app.close();
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});
