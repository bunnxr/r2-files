// =====================================================================
//  Edge cache for shared files: settings, the piece cache, filling, and the cache log.
//
//  Shared files (short links, public folders, signed links) of ANY size are kept in Cloudflare's cache
//  (caches.default) of each data centre, cut into PIECE-sized pieces (8 MiB), each under a key that
//  carries the file's ETag and the piece number:
//    https://PUBLIC_HOST/__edge2/<encoded path>?v=<etag>&p=<n>
//  A single cached object may be at most 512 MB on the Free plan; pieces get around that, so a 10 GB
//  video is cached too. Every play, seek and download is assembled from pieces (serveChunked):
//    - pieces already in this data centre come from the cache;
//    - missing ones are read from storage PAR at a time (in parallel), sent on in order, and put in
//      the cache in the background;
//    - after a range request, the next READ_AHEAD pieces are cached in the background (read-ahead),
//      so a video player's next request is already a cache hit.
//  A changed file has a new ETag, so new keys: an old copy is never served.
//
//  Free plan limits shape this: 50 subrequests per request (each cache read or write counts, so one
//  request makes at most OPS of them; pieces past that come straight from storage, uncached) and 6
//  connections at once (PAR). An open-ended Range ("bytes=N-") is answered with at most RANGE_CAP
//  pieces; media players simply ask for the next part. The multi-connection downloader (public.js)
//  asks for exactly one piece per request, so every one of its requests is a single cache read.
//
//  One fixed origin for every host (r2.bunnxr.com, bunnxr.com, and the app itself), so a file viewed
//  through either link host is cached once, and the app can check and preload the same pieces.
//
//  The cache cannot be listed or measured, and Cloudflare evicts rarely used pieces by itself. So each
//  file's first fill (and each preload) is written to a log in the bucket (.system/edge-log/, one empty
//  object per entry with the details in its custom metadata). The Cache page shows that log. Entries
//  older than the cache lifetime (30 days) are pruned by the hourly cron.
//
//  Settings (Settings → Edge cache) live in .system/edge-cache.json: { on, skip } (an old "max" is kept
//  but no longer limits anything: every size is cached). Without that file EDGE_CACHE_MAX_BYTES in
//  src/config.js decides (0 = off). skip lists R2 folders that are never cached (folder right-click
//  menu → Don't cache this folder); it covers their sub-folders too. Files there are served from
//  storage, not read from the cache either, so turning a folder off takes effect at once (within the
//  30-second settings memo) even for copies cached before.
// =====================================================================
import { HttpError, validKey, validPrefix, isInternal } from "./util.js";
import { store, sys, sameDrive } from "./storage/index.js";

export const EDGE_TTL = 2592000; // 30 days; a new version of a file has a new ETag, so new keys
export const EDGE_MAX = 512 * 1024 ** 2; // the largest single object the cache holds on the Free and Pro plans (a piece is far smaller)
const MIB = 1024 ** 2;
export const PIECE = 8 * MIB;  // piece size: small enough to keep memory low, big enough for few requests
const OPS = 40;                // cache reads + writes per request (Free plan: 50 subrequests per request)
const PAR = 3;                 // pieces read from storage at once (a Worker may hold 6 connections)
const RANGE_CAP = 8;           // pieces in one answer to an open-ended Range (64 MiB); players ask for more
const READ_AHEAD = 3;          // pieces cached in the background after a range request
const SETTINGS = ".system/edge-cache.json";
const LOG = ".system/edge-log/";

// ---------------------------------------------------------------------
//  Settings. Read on every shared-file request, so kept in this isolate for 30 seconds:
//  a change made in Settings takes up to half a minute to reach every data centre.
// ---------------------------------------------------------------------
let memo = null; // { at, cfg, val }
const clampMax = (v) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= MIB ? Math.min(n, EDGE_MAX) : null;
};
// skip: R2 folders ("a/b/") whose files, sub-folders included, are never cached (folder right-click menu)
const MAX_SKIP = 200;
const okSkip = (p) => typeof p === "string" && validPrefix(p) && p !== "" && !p.startsWith(".trash/") && !isInternal(p);
const cleanSkip = (v) => (Array.isArray(v) ? [...new Set(v.filter(okSkip))].slice(0, MAX_SKIP) : []);
// The folder in the list that covers this path (the path itself or a parent of it), or ""
export const skippedBy = (s, path) => (s && s.skip ? s.skip.find((p) => path.startsWith(p)) || "" : "");
export async function edgeSettings(c, fresh) {
  if (!fresh && memo && memo.cfg === c.EDGE_CACHE_MAX_BYTES && Date.now() - memo.at < 30000) return memo.val;
  let val = { on: c.EDGE_CACHE_MAX_BYTES > 0, max: clampMax(c.EDGE_CACHE_MAX_BYTES) || EDGE_MAX, skip: [], saved: false };
  try {
    const t = await sys(c).read(SETTINGS);
    if (t) { const j = JSON.parse(t); val = { on: j.on !== false, max: clampMax(j.max) || val.max, skip: cleanSkip(j.skip), saved: true }; }
  } catch (e) { /* no or unreadable settings: the config decides */ }
  memo = { at: Date.now(), cfg: c.EDGE_CACHE_MAX_BYTES, val };
  return val;
}
async function writeSettings(c, next) {
  await sys(c).write(SETTINGS, JSON.stringify(next), "application/json");
  memo = null;
  return edgeSettings(c, true);
}
export async function saveEdgeSettings(c, b) {
  const cur = await edgeSettings(c, true);
  const next = { on: b.on !== undefined ? !!b.on : cur.on, max: b.max !== undefined ? clampMax(b.max) || cur.max : cur.max, skip: cur.skip };
  return writeSettings(c, next);
}
// Turns caching off (cache: false) or back on (cache: true) for one R2 folder and everything in it.
// Turning it on also removes any folder inside it from the list, and the parent folder it falls under.
export async function setFolderCache(c, prefix, cache) {
  if (!okSkip(prefix) || !sameDrive(prefix, "")) throw new HttpError(400, "Invalid folder.");
  const cur = await edgeSettings(c, true);
  let skip = cur.skip.filter((p) => !p.startsWith(prefix)); // the folder itself and folders inside it
  if (cache) skip = skip.filter((p) => !prefix.startsWith(p)); // a parent folder that covers it
  else {
    if (skippedBy(cur, prefix) && skippedBy(cur, prefix) !== prefix) return cur; // a parent folder already covers it
    if (skip.length >= MAX_SKIP) throw new HttpError(400, "Up to " + MAX_SKIP + " folders can have caching turned off.");
    skip.push(prefix);
  }
  return writeSettings(c, { on: cur.on, max: cur.max, skip: skip.sort() });
}
// Is this file cached at all? (the cache is on, and the file is not in a folder that is never cached)
export async function edgeOn(c, key) {
  const s = await edgeSettings(c);
  return s.on && !(key && skippedBy(s, key));
}

const coloOf = (request) => (request && request.cf && typeof request.cf.colo === "string" ? request.cf.colo : "");
const pieceKey = (c, request, key, etag, n) =>
  (c.PUBLIC_HOST ? "https://" + c.PUBLIC_HOST : new URL(request.url).origin) + "/__edge2/" + encodeURIComponent(key) + "?v=" + encodeURIComponent(etag) + "&p=" + n;
const piecesOf = (size) => Math.ceil(size / PIECE);
const pieceLen = (size, n) => Math.min(PIECE, size - n * PIECE);
const take = (budget, n) => { if (budget.ops < n) return false; budget.ops -= n; return true; };
const bare = (e) => String(e || "").replace(/^W\//, "");

// Bytes [from, to] of a stream (offsets inside it), passed on chunk by chunk without collecting them
function sliceStream(stream, from, to) {
  let pos = 0;
  return stream.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      const a = Math.max(from - pos, 0), b = Math.min(to - pos + 1, chunk.length);
      if (a < b) ctl.enqueue(a === 0 && b === chunk.length ? chunk : chunk.subarray(a, b));
      pos += chunk.length;
      if (pos > to) ctl.terminate();
    },
  }));
}
const putHeaders = (len) => ({ "content-type": "application/octet-stream", "content-length": String(len), "cache-control": "public, max-age=" + EDGE_TTL });

// One piece, bytes [a, b] of it (offsets inside the piece), as a STREAM: nothing is collected in memory.
//   hit:  this data centre's cache answers the exact sub-range itself (the Cache API serves Range requests)
//   miss: the whole piece is read from storage; one branch goes to the cache (in the background), the
//         other to the viewer. The tee keeps at most one piece buffered when the viewer is slower.
// -> { stream, hit }. Throws if the file changed (other ETag) or storage fails.
async function getPiece(c, request, ctx, key, meta, n, budget, a, b, cacheIt = true) {
  const start = n * PIECE, len = pieceLen(meta.size, n);
  const ckey = pieceKey(c, request, key, meta.etag, n);
  const whole = a === 0 && b === len - 1;
  if (cacheIt && take(budget, 1)) {
    try {
      const hit = await caches.default.match(new Request(ckey, { headers: whole ? {} : { range: "bytes=" + a + "-" + b } }));
      if (hit && hit.body) {
        if (hit.status === 206 || (hit.status === 200 && whole)) return { stream: hit.body, hit: true };
        if (hit.status === 200) return { stream: sliceStream(hit.body, a, b), hit: true }; // a cache that ignored the range
        hit.body.cancel().catch(() => {});
      }
    } catch (e) { /* read it from storage */ }
  }
  const storeIt = cacheIt && take(budget, 1);
  // Not cached and not going to be: read just the bytes needed
  const rs = storeIt ? start : start + a, re = storeIt ? start + len - 1 : start + b;
  const r = await store(c).get(key, { method: "GET", headers: { range: "bytes=" + rs + "-" + re } });
  if ((r.status !== 206 && r.status !== 200) || !r.body) { if (r.body) r.body.cancel().catch(() => {}); throw new Error("storage answered " + r.status); }
  const et = r.headers.get("etag");
  if (et && bare(et) !== bare(meta.etag)) { r.body.cancel().catch(() => {}); throw new Error("the file changed"); }
  let body = r.status === 200 ? sliceStream(r.body, rs, re) : r.body; // a storage that ignored the Range
  if (!storeIt) return { stream: body, hit: false };
  const [toCache, toViewer] = body.tee();
  const put = caches.default.put(ckey, new Response(toCache, { headers: putHeaders(len) })).catch(() => {});
  try { ctx.waitUntil(put); } catch (e) { /* no context: the put still runs while this request lives */ }
  return { stream: whole ? toViewer : sliceStream(toViewer, a, b), hit: false };
}

// Cache one piece without sending it anywhere (read-ahead and preload). Resolves when it is stored.
async function fillPiece(c, request, key, meta, n, budget) {
  const ckey = pieceKey(c, request, key, meta.etag, n), len = pieceLen(meta.size, n), start = n * PIECE;
  if (take(budget, 1)) {
    const hit = await caches.default.match(ckey).catch(() => null);
    if (hit) { if (hit.body) hit.body.cancel().catch(() => {}); return "hit"; }
  }
  if (!take(budget, 1)) return "skipped";
  const r = await store(c).get(key, { method: "GET", headers: { range: "bytes=" + start + "-" + (start + len - 1) } });
  if ((r.status !== 206 && r.status !== 200) || !r.body) { if (r.body) r.body.cancel().catch(() => {}); throw new Error("storage answered " + r.status); }
  const et = r.headers.get("etag");
  if (et && bare(et) !== bare(meta.etag)) { r.body.cancel().catch(() => {}); throw new Error("the file changed"); }
  await caches.default.put(ckey, new Response(r.status === 200 ? sliceStream(r.body, start, start + len - 1) : r.body, { headers: putHeaders(len) }));
  return "filled";
}

// "bytes=a-b" | "bytes=a-" | "bytes=-n" -> { start, end, open } | null (no or unusable Range) | "bad" (416)
function parseRange(hdr, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(hdr || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end, open = false;
  if (m[1] === "") { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); open = m[2] === ""; end = open ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return start <= end && start < size ? { start, end, open } : "bad";
}

// ---------------------------------------------------------------------
//  Serving a file from pieces. meta: { etag, size, type, modified }. range: the Range header to honour
//  ("" = the whole file). Returns a Response (200 / 206 / 416), or null when the first piece cannot be
//  read (the caller then serves the file from storage as before).
// ---------------------------------------------------------------------
const logged = new Set(); // files whose first fill was logged by this isolate
export async function serveChunked(c, request, ctx, key, meta, range) {
  const size = meta.size;
  let start = 0, end = size - 1, partial = false, open = false;
  const r = range ? parseRange(range, size) : null;
  if (r === "bad") return new Response(null, { status: 416, headers: { "content-range": "bytes */" + size, "accept-ranges": "bytes" } });
  if (r) {
    ({ start, end, open } = r); partial = true;
    // an open-ended range gets at most RANGE_CAP pieces, ending on a piece boundary; the player asks again
    if (open) end = Math.min(end, (Math.floor(start / PIECE) + RANGE_CAP) * PIECE - 1);
  }
  const first = Math.floor(start / PIECE), last = Math.floor(end / PIECE);
  const headers = new Headers({ "content-length": String(end - start + 1), "accept-ranges": "bytes", etag: meta.etag });
  if (meta.type) headers.set("content-type", meta.type);
  if (meta.modified) headers.set("last-modified", meta.modified);
  if (partial) headers.set("content-range", "bytes " + start + "-" + end + "/" + size);
  const budget = { ops: OPS };
  const colo = coloOf(request);

  if (request.method === "HEAD") return new Response(null, { status: partial ? 206 : 200, headers });

  // The bytes wanted from piece n (offsets inside it)
  const part = (n) => [n === first ? start - n * PIECE : 0, n === last ? end - n * PIECE : pieceLen(size, n) - 1];
  // Pieces opened ahead of the one being sent (up to PAR), so storage reads overlap. Opening a piece
  // starts its storage read and, on a miss, its cache write; its bytes flow when it is piped below.
  const opened = new Map();
  let next = first;
  const open_ = () => {
    while (opened.size < PAR && next <= last) {
      const n = next++;
      const p = getPiece(c, request, ctx, key, meta, n, budget, ...part(n));
      p.catch(() => {}); // handled where it is awaited
      opened.set(n, p);
    }
  };
  open_();
  let firstPiece;
  try { firstPiece = await opened.get(first); } catch (e) { opened.clear(); return null; }
  headers.set("x-edge-cache", firstPiece.hit ? "HIT" : "MISS");
  if (!firstPiece.hit && first === 0 && !logged.has(key + meta.etag)) {
    logged.add(key + meta.etag);
    try { ctx.waitUntil(logFill(c, { key, size, etag: meta.etag, colo, via: "view" }).catch(() => {})); } catch (e) { /* no log */ }
  }

  // Pieces are piped one after another into one response stream: no bytes are copied or collected
  const { readable, writable } = new TransformStream();
  (async () => {
    try {
      for (let n = first; n <= last; n++) {
        const piece = n === first ? firstPiece : await opened.get(n);
        opened.delete(n);
        open_();
        await piece.stream.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    } catch (e) {
      for (const p of opened.values()) p.then((x) => x.stream.cancel().catch(() => {}), () => {});
      opened.clear();
      writable.abort(e).catch(() => {});
    }
  })();

  // Read-ahead after an open-ended range (a media player: it will soon ask for what follows).
  // Not after a closed range: the downloader asks for every piece itself.
  if (partial && open && last + 1 < piecesOf(size)) {
    const ahead = async () => {
      for (let n = last + 1; n <= Math.min(last + READ_AHEAD, piecesOf(size) - 1); n++) {
        if (budget.ops < 2) break;
        try { await fillPiece(c, request, key, meta, n, budget); } catch (e) { break; }
      }
    };
    try { ctx.waitUntil(ahead()); } catch (e) { /* no read-ahead */ }
  }
  return new Response(readable, { status: partial ? 206 : 200, headers });
}

// ---------------------------------------------------------------------
//  The cache log (needs the R2 binding: listing with custom metadata is a binding feature).
//  Names start with an inverted timestamp, so the newest entry lists first, and everything after
//  the 30-day mark is older than the cache itself and can go.
// ---------------------------------------------------------------------
const INV = 9999999999999;
const logName = (t) => LOG + String(INV - t).padStart(13, "0") + "-" + crypto.randomUUID().slice(0, 8);
async function logFill(c, { key, size, etag, colo, via }) {
  if (!c.R2) return;
  await c.R2.put(logName(Date.now()), "", { customMetadata: { k: key, s: String(size), e: etag, c: colo || "", v: via || "view", t: String(Date.now()) } });
}
// One page of the log, newest first: { entries: [{ key, size, etag, colo, via, t }], cursor }
export async function readEdgeLog(c, cursor) {
  if (!c.R2) return { entries: [], cursor: "", off: "The cache log needs the R2 binding ([[r2_buckets]] in wrangler.toml)." };
  const r = await c.R2.list({ prefix: LOG, limit: 500, cursor: cursor || undefined, include: ["customMetadata"] });
  const entries = r.objects.map((o) => {
    const m = o.customMetadata || {};
    return { key: m.k || "", size: Number(m.s) || 0, etag: m.e || "", colo: m.c || "", via: m.v || "view", t: Number(m.t) || 0 };
  }).filter((e) => e.key);
  return { entries, cursor: r.truncated ? r.cursor : "" };
}
// Deletes log entries: all of them, or (olderThan, in ms) the ones older than that. Up to 5,000 per call.
export async function clearEdgeLog(c, olderThan) {
  if (!c.R2) return { deleted: 0, more: false };
  const startAfter = olderThan ? LOG + String(INV - (Date.now() - olderThan)).padStart(13, "0") : undefined;
  let deleted = 0, cursor, more = false;
  for (let i = 0; i < 5; i++) {
    const r = await c.R2.list({ prefix: LOG, limit: 1000, cursor, startAfter: cursor ? undefined : startAfter });
    if (r.objects.length) { await c.R2.delete(r.objects.map((o) => o.key)); deleted += r.objects.length; }
    more = r.truncated;
    if (!more) break;
    cursor = r.cursor;
  }
  return { deleted, more };
}
// Hourly cron: entries older than the cache lifetime describe nothing that can still be cached
export const pruneEdgeLog = (c) => clearEdgeLog(c, EDGE_TTL * 1000);

// ---------------------------------------------------------------------
//  The app's Cache tools: how much of this file is cached in the data centre near me, and preload it
// ---------------------------------------------------------------------
async function probe(c, request, key) {
  if (typeof key !== "string" || !validKey(key, "file") || isInternal(key) || key.startsWith(".trash/")) throw new HttpError(400, "Invalid file.");
  const colo = coloOf(request);
  const head = await store(c).head(key);
  if (head.status === 404) throw new HttpError(404, "File not found.");
  if (!head.ok) throw new HttpError(502, "Could not read the file (" + head.status + ").");
  const etag = head.headers.get("etag") || "", size = Number(head.headers.get("content-length")) || 0;
  const s = await edgeSettings(c), skip = skippedBy(s, key);
  const pieces = size ? piecesOf(size) : 0;
  const base = { key, size, colo, pieces, cachedPieces: 0, sampled: false, cacheable: false, cached: false };
  if (!s.on) return Object.assign(base, { reason: "The edge cache is off (Settings → Edge cache)." });
  if (skip) return Object.assign(base, { reason: "Caching is turned off for the folder " + skip + " (right-click the folder to turn it back on)." });
  if (!c.PUBLIC_HOST) return Object.assign(base, { reason: "Shared links are off (PUBLIC_HOST is empty), so nothing is cached." });
  if (typeof caches === "undefined") return Object.assign(base, { reason: "The cache is not available here." });
  if (!etag) return Object.assign(base, { reason: "This file has no ETag, so it is never cached." });
  if (!size) return Object.assign(base, { reason: "Empty files are not cached." });
  // Count cached pieces: all of them up to OPS, otherwise OPS evenly spread ones (an estimate)
  const check = pieces <= OPS ? [...Array(pieces).keys()] : [...Array(OPS).keys()].map((i) => Math.floor((i * pieces) / OPS));
  let hits = 0;
  await Promise.all(check.map(async (n) => {
    try { const h = await caches.default.match(pieceKey(c, request, key, etag, n)); if (h) { hits++; if (h.body) h.body.cancel().catch(() => {}); } } catch (e) { /* counts as missing */ }
  }));
  const cachedPieces = pieces <= OPS ? hits : Math.round((hits / check.length) * pieces);
  return Object.assign(base, { cacheable: true, cached: hits === check.length, cachedPieces, sampled: pieces > OPS, etag });
}
const pub = (p) => ({ key: p.key, size: p.size, colo: p.colo, pieces: p.pieces, cachedPieces: p.cachedPieces, sampled: p.sampled, cacheable: p.cacheable, cached: p.cached, reason: p.reason || "" });
export async function edgeStatus(c, request, key) { return pub(await probe(c, request, key)); }

// Preload into the data centre this request runs in, one round at a time: pieces `from` onwards, PAR in
// parallel, as many as the request's budget allows (about 20 pieces = 160 MiB per round). The app calls
// again with `next` until `done`.
export async function edgeWarm(c, request, key, from) {
  if (typeof key !== "string" || !validKey(key, "file") || isInternal(key) || key.startsWith(".trash/")) throw new HttpError(400, "Invalid file.");
  const s = await edgeSettings(c);
  if (!s.on) throw new HttpError(400, "The edge cache is off (Settings → Edge cache).");
  if (skippedBy(s, key)) throw new HttpError(400, "Caching is turned off for this folder.");
  if (!c.PUBLIC_HOST || typeof caches === "undefined") throw new HttpError(400, "The cache is not available.");
  const head = await store(c).head(key);
  if (head.status === 404) throw new HttpError(404, "File not found.");
  if (!head.ok) throw new HttpError(502, "Could not read the file (" + head.status + ").");
  const meta = { etag: head.headers.get("etag") || "", size: Number(head.headers.get("content-length")) || 0 };
  if (!meta.etag || !meta.size) throw new HttpError(400, "This file cannot be cached.");
  const pieces = piecesOf(meta.size);
  const budget = { ops: OPS };
  let n = Math.max(0, Math.floor(Number(from) || 0)), failed = 0;
  // each missing piece costs a cache read and a write; stop while there is budget for a full batch
  while (n < pieces && budget.ops >= PAR * 2) {
    const batch = [];
    for (let i = 0; i < PAR && n < pieces; i++, n++) batch.push(n);
    const results = await Promise.allSettled(batch.map((k) => fillPiece(c, request, key, meta, k, budget)));
    failed += results.filter((x) => x.status === "rejected").length;
  }
  const done = n >= pieces;
  if (done) await logFill(c, { key, size: meta.size, etag: meta.etag, colo: coloOf(request), via: "preload" }).catch(() => {});
  return { key, size: meta.size, colo: coloOf(request), pieces, next: n, done, failed };
}
