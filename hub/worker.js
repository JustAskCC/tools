// Kowit Listings Hub API. Cloudflare Worker with a D1 database bound as DB
// and a secret called HUB_PASSWORD. Everything needs the password.

const ORIGINS = ['https://tools.justaskcc.com'];

function cors(req) {
  const o = req.headers.get('Origin') || '';
  const allow = ORIGINS.includes(o) ? o : ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'content-type,x-hub-key',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(req, obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, cors(req))
  });
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, patch) {
  const out = Object.assign({}, base);
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (isObj(v) && v.__delete__ === true) { delete out[k]; continue; }
    if (isObj(v) && isObj(out[k])) out[k] = merge(out[k], v);
    else out[k] = v;
  }
  return out;
}

function splitPath(p) {
  const parts = String(p || '').split('/');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]{1,60}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{1,80}$/.test(parts[1])) return null;
  return { coll: parts[0], id: parts[1] };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    if (!env.HUB_PASSWORD) return json(req, { error: 'not_configured' }, 500);
    if (!same(req.headers.get('x-hub-key') || '', env.HUB_PASSWORD)) return json(req, { error: 'bad_password' }, 401);
    const db = env.DB;

    if (url.pathname === '/api/ping') return json(req, { ok: true });

    if (url.pathname === '/api/all') {
      const since = Number(url.searchParams.get('since') || 0);
      const rs = await db.prepare('SELECT path, coll, id, data, version, deleted, updated_at FROM docs WHERE updated_at > ?1 ORDER BY updated_at').bind(since).all();
      const docs = (rs.results || []).map(r => ({
        path: r.path, coll: r.coll, id: r.id, version: r.version, deleted: !!r.deleted,
        updated: r.updated_at, data: r.deleted ? null : JSON.parse(r.data || '{}')
      }));
      return json(req, { docs, now: Date.now() });
    }

    if (req.method !== 'POST') return json(req, { error: 'not_found' }, 404);
    let body;
    try { body = await req.json(); } catch (e) { return json(req, { error: 'bad_json' }, 400); }

    if (url.pathname === '/api/write') {
      const ops = Array.isArray(body.ops) ? body.ops.slice(0, 50) : [];
      const now = Date.now();
      const stmts = [];
      for (const op of ops) {
        const sp = splitPath(op.path);
        if (!sp) return json(req, { error: 'bad_path' }, 400);
        if (op.op === 'delete') {
          stmts.push(db.prepare('INSERT INTO docs (path,coll,id,data,version,deleted,updated_at) VALUES (?1,?2,?3,NULL,1,1,?4) ON CONFLICT(path) DO UPDATE SET data=NULL, deleted=1, version=version+1, updated_at=?4').bind(op.path, sp.coll, sp.id, now));
          continue;
        }
        if (op.op === 'set') {
          const d = JSON.stringify(op.data || {});
          if (d.length > 400000) return json(req, { error: 'too_big' }, 413);
          stmts.push(db.prepare('INSERT INTO docs (path,coll,id,data,version,deleted,updated_at) VALUES (?1,?2,?3,?4,1,0,?5) ON CONFLICT(path) DO UPDATE SET data=?4, deleted=0, version=version+1, updated_at=?5').bind(op.path, sp.coll, sp.id, d, now));
          continue;
        }
        if (op.op === 'update' || op.op === 'merge') {
          const row = await db.prepare('SELECT data, deleted FROM docs WHERE path=?1').bind(op.path).first();
          if (!row || row.deleted) {
            if (op.op === 'update') continue;
          }
          const base = row && !row.deleted ? JSON.parse(row.data || '{}') : {};
          const d = JSON.stringify(merge(base, op.data || {}));
          if (d.length > 400000) return json(req, { error: 'too_big' }, 413);
          stmts.push(db.prepare('INSERT INTO docs (path,coll,id,data,version,deleted,updated_at) VALUES (?1,?2,?3,?4,1,0,?5) ON CONFLICT(path) DO UPDATE SET data=?4, deleted=0, version=version+1, updated_at=?5').bind(op.path, sp.coll, sp.id, d, now));
          continue;
        }
        return json(req, { error: 'bad_op' }, 400);
      }
      if (stmts.length) await db.batch(stmts);
      return json(req, { ok: true, count: stmts.length, now });
    }

    if (url.pathname === '/api/import') {
      const docs = Array.isArray(body.docs) ? body.docs : [];
      const now = Date.now();
      let n = 0;
      for (let i = 0; i < docs.length; i += 50) {
        const stmts = [];
        for (const d of docs.slice(i, i + 50)) {
          const sp = splitPath(d.path);
          if (!sp) continue;
          stmts.push(db.prepare('INSERT INTO docs (path,coll,id,data,version,deleted,updated_at) VALUES (?1,?2,?3,?4,1,0,?5) ON CONFLICT(path) DO UPDATE SET data=?4, deleted=0, version=version+1, updated_at=?5').bind(d.path, sp.coll, sp.id, JSON.stringify(d.data || {}), now));
        }
        if (stmts.length) { await db.batch(stmts); n += stmts.length; }
      }
      return json(req, { ok: true, imported: n });
    }

    return json(req, { error: 'not_found' }, 404);
  }
};
