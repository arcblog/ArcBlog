const DEFAULT_LIMIT = 24;

function stripMarkdown(value) {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s>#*+-]+/gm, '')
    .replace(/[*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function excerpt(value, limit = 260) {
  const text = stripMarkdown(value);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()}…`;
}

function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    throw new Error('baseUrl must be a valid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('baseUrl must use http or https');
  if (url.username || url.password) throw new Error('baseUrl must not contain credentials');
  if (url.search || url.hash) throw new Error('baseUrl must not contain a query string or fragment');
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href.replace(/\/$/, '');
}

export function normalizeSource(source) {
  const id = String(source?.id || '').trim();
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(id)) throw new Error('source id must be a lowercase slug');
  const label = String(source?.label || '').trim();
  if (!label || label.length > 80) throw new Error('source label must be 1–80 characters');
  const blocklet = String(source?.blocklet || 'arcblog').trim();
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(blocklet)) throw new Error('blocklet id must be a lowercase slug');
  const baseUrl = normalizeBaseUrl(source.baseUrl);
  const publicUrl = source.publicUrl ? normalizeBaseUrl(source.publicUrl) : baseUrl;
  return { id, label, baseUrl, publicUrl, blocklet };
}

async function rpc(source, type, path, signal) {
  const endpoint = new URL('/api/afs/rpc', source.baseUrl).href;
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ type, path, blocklet: source.blocklet }),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw new Error(`ArcBlog AFS RPC unreachable at ${source.baseUrl}: ${error.message}`);
  }
  if (!response.ok) throw new Error(`ArcBlog AFS RPC answered HTTP ${response.status}`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('ArcBlog AFS RPC returned non-JSON');
  }
  if (!payload || payload.ok !== true) {
    throw new Error(`ArcBlog AFS RPC refused ${type} ${path}: ${payload?.code || 'AFS_ERROR'} ${payload?.error || ''}`.trim());
  }
  return payload.data;
}

/**
 * Read public posts from an ArcBlog through the blocklet's HTTP AFS endpoint.
 * This is the same AFS data plane used by the CLI; no HTML scraping and no token are needed.
 * Only the published posts collection is requested. The source's networkRead stays the authority.
 */
export async function fetchArcBlogSource(sourceInput, { timeoutMs = 10_000, limit = DEFAULT_LIMIT } = {}) {
  const source = normalizeSource(sourceInput);
  const publicBase = source.publicUrl || source.baseUrl;
  const signal = AbortSignal.timeout(timeoutMs);
  const root = '/instance/app/arcblog/posts';
  const stat = await rpc(source, 'stat', root, signal);
  const mode = stat?.meta?.accessMode;
  if (mode !== 'readonly' && mode !== 'readwrite') {
    throw new Error(`ArcBlog posts are not readable by a guest: accessMode=${mode || 'unknown'}`);
  }
  const listed = await rpc(source, 'list', root, signal);
  const entries = (Array.isArray(listed) ? listed : listed?.entries || [])
    .filter((entry) => entry && typeof entry.path === 'string' && entry.path.endsWith('.json'))
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
    .slice(0, limit);

  const items = [];
  for (const entry of entries) {
    let record;
    try {
      record = await rpc(source, 'read', entry.path, signal);
    } catch (error) {
      // One unreadable record must not hide the rest of the public feed.
      if (entries.length === 1) throw error;
      continue;
    }
    const content = typeof record?.content === 'string' ? JSON.parse(record.content) : record?.content;
    if (!content || content.status !== 'published' || content.visibility !== 'public') continue;
    const slug = String(content.slug || entry.id.replace(/\.json$/, ''));
    if (!slug || slug.includes('/')) continue;
    const publishedAt = content.publishedAt || content.updatedAt || entry.updatedAt || null;
    items.push({
      key: `${source.id}:${slug}`,
      slug,
      title: String(content.title || slug),
      summary: String(content.summary || ''),
      excerpt: excerpt(content.summary || content.body || ''),
      category: String(content.category || ''),
      tags: Array.isArray(content.tags) ? content.tags.map(String) : [],
      author: content.authorName ? { name: String(content.authorName), did: content.authorDid || null } : null,
      publishedAt,
      contentHash: content.contentHash || null,
      url: new URL(`/posts/${encodeURIComponent(slug)}`, `${publicBase}/`).href,
      sourceId: source.id,
      sourceLabel: source.label,
      sourceUrl: publicBase,
    });
  }
  items.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  return { source, items, count: items.length };
}

export function createContentFeed({ getSources, fetchSource = fetchArcBlogSource, cacheTtlMs = 30_000 }) {
  let cached = null;
  let expiresAt = 0;
  return {
    invalidate() {
      cached = null;
      expiresAt = 0;
    },
    async read({ refresh = false } = {}) {
      if (!refresh && cached && Date.now() < expiresAt) return cached;
      const sources = getSources();
      const settled = await Promise.allSettled(sources.map((source) => fetchSource(source)));
      const items = [];
      const reports = [];
      settled.forEach((result, index) => {
        const source = sources[index];
        if (result.status === 'fulfilled') {
          items.push(...result.value.items);
          reports.push({ id: source.id, label: source.label, baseUrl: source.baseUrl, publicUrl: source.publicUrl || source.baseUrl, blocklet: source.blocklet, status: 'ok', count: result.value.count, error: null });
        } else {
          reports.push({ id: source.id, label: source.label, baseUrl: source.baseUrl, publicUrl: source.publicUrl || source.baseUrl, blocklet: source.blocklet, status: 'error', count: 0, error: String(result.reason?.message || result.reason) });
        }
      });
      items.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
      cached = {
        ok: true,
        fetchedAt: new Date().toISOString(),
        transport: 'guest AFS RPC · /api/afs/rpc · /instance/app/arcblog/posts',
        sources: reports,
        items,
        total: items.length,
      };
      expiresAt = Date.now() + cacheTtlMs;
      return cached;
    },
  };
}
