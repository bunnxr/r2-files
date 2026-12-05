// Everything served on PUBLIC_HOST (for example r2.bunnxr.com):
//   https://HOST/<name>                          short link (see links.js), optionally expiring
//   https://HOST/<folder>/<file>                 files inside a PUBLIC_FOLDERS folder
//   https://HOST/<folder>/<file>?e=<unix>&s=<sig>  older signed links (still honoured)
// The Worker checks the rules, then streams the file from where it lives: R2, or Zenith for paths
// starting with "zenith:/" (range requests work, so video seeks). Nothing is buffered.
import { validKey, isInternal, viewMime } from "./util.js";
import { encPath } from "./sigv4.js";
import { store, driveOf } from "./storage/index.js";
import { contentDisposition } from "./uploads.js";
import { lookupLink, dropExpired } from "./links.js";
import { edgeLimit, edgeKey, scheduleFill } from "./edge.js";

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));

// Links are signed with a key derived from SECRET_ACCESS_KEY (changing that secret invalidates all links)
async function shareKey(c) {
  const root = await crypto.subtle.importKey("raw", enc.encode(c.SECRET_ACCESS_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const raw = await crypto.subtle.sign("HMAC", root, enc.encode("r2-file-manager/share-link/v1"));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
const signShare = async (c, key, exp) => b64u(await crypto.subtle.sign("HMAC", await shareKey(c), enc.encode(key + "\n" + exp)));
async function verifyShare(c, key, exp, sig) {
  const e = Number(exp);
  if (!Number.isInteger(e) || e * 1000 < Date.now()) return "expired";
  try {
    return (await crypto.subtle.verify("HMAC", await shareKey(c), unb64u(sig), enc.encode(key + "\n" + e))) ? "ok" : "bad";
  } catch (err) { return "bad"; }
}

export const isPublicKey = (c, key) => c.PUBLIC_FOLDER_LIST.some((p) => key.startsWith(p));

// Link for the "Copy link" button: on PUBLIC_HOST when configured, otherwise a plain R2 signed URL
export async function shareUrl(c, key, seconds) {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  if (c.PUBLIC_HOST) {
    return { url: "https://" + c.PUBLIC_HOST + "/" + encPath(key) + "?e=" + exp + "&s=" + (await signShare(c, key, exp)), expires: exp };
  }
  return { url: await store(c).signedLink(key, seconds), expires: exp };
}

const plain = (text, status) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });

// ---------------------------------------------------------------------
//  Edge cache for shared files (keys, settings, filling and the cache log: src/edge.js). Without it
//  every play, seek and download pulls every byte from the bucket. A file up to the size limit
//  (Settings → Edge cache, else EDGE_CACHE_MAX_BYTES) is kept in the data centre's cache under a key
//  that carries its ETag, so a changed file is a different key and never served stale. The Cache API
//  itself answers Range (206) and If-None-Match / If-Modified-Since (304) from it. On a miss the file
//  streams from storage as before and fills the cache in the background. The link rules (expiry,
//  view-only checks, public folders, signed links) run in servePublic before this, on every request.
//  Any cache error: served as before.
// ---------------------------------------------------------------------

// Streams one file to the client. Used for public files and links, and for the same-origin /api/read.
// view: show in the browser (inline, with a content type the browser understands)
// edge: use the edge cache (shared links only, never /api/read); ctx: the request's context, for waitUntil
async function streamObject(c, request, key, { dl, view, cache, cors, edge, ctx }) {
  const query = {};
  const name = key.split("/").pop();
  const vmime = view && !dl ? viewMime(name) : "";
  if (dl) query["response-content-disposition"] = contentDisposition("attachment", key);
  else if (vmime) query["response-content-disposition"] = contentDisposition("inline", key);
  const h = {};
  for (const n of ["range", "if-none-match", "if-modified-since", "if-match", "if-range"]) { const v = request.headers.get(n); if (v) h[n] = v; }
  let res, edgeState = "", toFill = null;
  // GET and HEAD (a HEAD is answered from the cache without a body, so `curl -I` shows x-edge-cache too)
  let limit = 0;
  if (edge && ctx && (request.method === "GET" || request.method === "HEAD") && !h["if-match"] && typeof caches !== "undefined") {
    try { limit = await edgeLimit(c, key); } catch (err) { limit = 0; } // 0 also for files in a folder that is never cached
  }
  if (limit > 0) {
    let head = null;
    try { head = await store(c).head(key); } catch (err) { /* served from storage below, as before */ }
    if (head && head.status === 404) return plain("Not found", 404);
    try {
      const etag = head && head.ok ? head.headers.get("etag") || "" : "";
      const size = head && head.ok ? Number(head.headers.get("content-length")) : 0;
      if (etag && size > 0 && size <= limit) {
        const ckey = edgeKey(c, request, key, etag);
        const mh = new Headers();
        for (const n of ["range", "if-none-match", "if-modified-since"]) { if (h[n]) mh.set(n, h[n]); }
        if (h["if-range"] && h["if-range"] !== etag) mh.delete("range"); // the browser's copy is old: send it the whole file
        const hit = await caches.default.match(new Request(ckey, { headers: mh }));
        if (hit) {
          res = hit; edgeState = "HIT";
          if (request.method === "HEAD" && hit.body) hit.body.cancel().catch(() => {});
        }
        else { edgeState = "MISS"; toFill = { ckey, etag }; }
      }
    } catch (err) { res = undefined; edgeState = ""; toFill = null; }
  }
  if (!res) {
    try { res = await store(c).get(key, { method: request.method === "HEAD" ? "HEAD" : "GET", headers: h, query }); } catch (err) { return plain("Storage is unavailable.", 502); }
    if (toFill && res.status < 300) scheduleFill(c, ctx, request, key, toFill.ckey, toFill.etag);
  }
  if (res.status === 404) return plain("Not found", 404);
  if (res.status >= 400 && res.status !== 412 && res.status !== 416) return plain("Storage error.", 502);
  const out = new Headers();
  for (const n of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "content-disposition"]) { const v = res.headers.get(n); if (v) out.set(n, v); }
  if (vmime) out.set("content-type", vmime);
  // Files dropped onto Zenith over SMB may have no stored type: guess it from the name
  else if (!out.get("content-type")) out.set("content-type", viewMime(name) || "application/octet-stream");
  // and the storage may ignore response-content-disposition, so set it here as well
  if (query["response-content-disposition"] && !out.get("content-disposition")) out.set("content-disposition", query["response-content-disposition"]);
  out.set("cache-control", cache);
  out.set("x-content-type-options", "nosniff");
  out.set("referrer-policy", "no-referrer");
  if (cors) out.set("access-control-allow-origin", "*");
  if (edgeState) out.set("x-edge-cache", edgeState); // HIT: served from this data centre's cache; MISS: from the bucket
  // HTML and SVG must not be able to run scripts: not on the public host, and not on the app's own
  // origin either (/api/read, which is how files on Zenith are shown in the app)
  if (/^(text\/html|image\/svg\+xml|application\/xhtml)/i.test(out.get("content-type") || "")) out.set("content-security-policy", "sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'");
  return new Response(request.method === "HEAD" ? null : res.body, { status: res.status, headers: out });
}

// Same-origin read for the app itself (zip browsing, text viewer, zipping, and showing or downloading
// files on Zenith). No CORS on the bucket is needed for this.
//   ?dl=1      download (attachment)          ?inline=1   show in the browser
export const proxyRead = (c, request, key, url) => {
  const dl = !!url && url.searchParams.get("dl") === "1", view = !!url && url.searchParams.get("inline") === "1";
  return streamObject(c, request, key, { dl, view, cache: "no-store", cors: false });
};

// ---------------------------------------------------------------------
//  Viewer page for short links opened in a tab: the site's logo as the tab icon and the file name as the
//  title. The page itself is empty apart from the file, shown full size (video / audio player,
//  image, PDF or text). The bunny logo matches public/favicon.ico and the app header.
// ---------------------------------------------------------------------
// The bunny (as in the shortener): cobalt on light tabs, lighter cobalt on dark ones; the ear twitches.
const BUNNY_ICON = "data:image/svg+xml," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' viewBox='2.5 2 35 35' fill='none' stroke='#1a37c2' stroke-width='3.4' stroke-linecap='round'><style>@media (prefers-color-scheme:dark){svg{stroke:#8191dd}}.e{transform-box:fill-box;transform-origin:50% 100%;animation:t 7s 2.5s infinite}@keyframes t{0%,90%,100%{transform:rotate(0)}93%{transform:rotate(11deg)}96%{transform:rotate(-4deg)}}</style><path d='M15 24C9 14 11 3 16 4C20 5 19 15 19 24'/><path class='e' d='M25 24C31 14 29 3 24 4C20 5 21 15 21 24'/><rect x='9' y='24' width='22' height='11' rx='5.5'/></svg>");
const escHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

// Plays the bunny's ear twitch in the tab icon (Chrome / Edge don't animate tab icons themselves) by
// swapping the icon frame by frame; same bunny, colours and timing as the app (public/app.js, tabBunny).
const TAB_TWITCH = "(function(){var l=document.querySelector('link[rel=icon]');if(!l||matchMedia('(prefers-reduced-motion: reduce)').matches)return;" +
  "var dk=matchMedia('(prefers-color-scheme: dark)');" +
  "function ic(a){return 'data:image/svg+xml,'+encodeURIComponent(\"<svg xmlns='http://www.w3.org/2000/svg' viewBox='2.5 2 35 35' fill='none' stroke='\"+(dk.matches?'#8191dd':'#1a37c2')+\"' stroke-width='3.4' stroke-linecap='round'><path d='M15 24C9 14 11 3 16 4C20 5 19 15 19 24'/><path transform='rotate(\"+a+\" 25.2 24)' d='M25 24C31 14 29 3 24 4C20 5 21 15 21 24'/><rect x='9' y='24' width='22' height='11' rx='5.5'/></svg>\")}" +
  "var K=[[0,0],[210,11],[420,-4],[700,0]];function ang(t){for(var i=1;i<K.length;i++)if(t<=K[i][0])return K[i-1][1]+(K[i][1]-K[i-1][1])*(t-K[i-1][0])/(K[i][0]-K[i-1][0]);return 0}" +
  "function tw(){var s=performance.now();(function f(){var t=performance.now()-s;l.href=ic(ang(t).toFixed(1));if(t<700)setTimeout(f,40)})()}" +
  "l.href=ic(0);dk.addEventListener('change',function(){l.href=ic(0)});setTimeout(function lp(){tw();setTimeout(lp,3000)},1000)})();";

// iPhone / iPad: Safari shows only the FIRST page of a PDF inside a frame. There the viewer page draws the
// PDF itself with PDF.js (public/pdfjs, served as /_pdf.mjs + /_pdf.worker.mjs by worker.js): every page in
// one scrolling column, each drawn when it comes near the screen. Other browsers keep their own viewer
// (the iframe). No download / save controls either way. If PDF.js fails, the iframe comes back.
const PDF_IOS = "const ios=/iP(hone|ad|od)/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);" +
  "const fr=document.querySelector('iframe');" +
  "if(ios&&fr){const box=document.createElement('div');box.id='pdf';fr.replaceWith(box);" +
  "try{const p=await import('/_pdf.mjs');p.GlobalWorkerOptions.workerSrc='/_pdf.worker.mjs';" +
  "const doc=await p.getDocument({url:location.pathname+'?raw=1',isEvalSupported:false}).promise;" +
  "const dpr=Math.min(window.devicePixelRatio||1,2),v1=(await doc.getPage(1)).getViewport({scale:1});" +
  "const draw=async(s)=>{const pg=await doc.getPage(+s.dataset.n),b=pg.getViewport({scale:1});s.style.aspectRatio=b.width+'/'+b.height;" +
  "const v=pg.getViewport({scale:s.clientWidth/b.width*dpr}),c=document.createElement('canvas');c.width=Math.floor(v.width);c.height=Math.floor(v.height);s.appendChild(c);" +
  "await pg.render({canvasContext:c.getContext('2d'),viewport:v}).promise};" +
  "const io=new IntersectionObserver((es)=>{for(const e of es)if(e.isIntersecting){io.unobserve(e.target);draw(e.target)}},{rootMargin:'1200px 0px'});" +
  "for(let i=1;i<=doc.numPages;i++){const s=document.createElement('div');s.className='pg';s.dataset.n=i;s.style.aspectRatio=v1.width+'/'+v1.height;box.appendChild(s);io.observe(s)}" +
  "}catch(e){box.replaceWith(fr)}}";

// Sub-requests a view-only file may be loaded by (from the viewer page). "empty" covers the
// follow-up range requests some built-in viewers make (e.g. large PDFs).
const VIEW_DESTS = new Set(["video", "audio", "image", "iframe", "embed", "object", "empty"]);

// guard: view-only link. Hides the download / picture-in-picture options, turns off right-click and
// the long-press menu, and hides the PDF toolbar (Chrome / Edge honour #toolbar=0).
// ext: where the page loads the file from, when not from this link itself ("?raw=1"): a presigned
// address on the Oracle VPS, so the bytes go straight from the VPS to the viewer, not through Cloudflare.
function viewerPage(key, cache, guard, ext) {
  const name = key.split("/").pop(), mime = viewMime(name);
  if (!mime || /^text\/html/.test(mime)) return null; // HTML files show themselves (sandboxed)
  const pdf = mime === "application/pdf";
  const n = escHtml(name);
  const src = ext ? escHtml(ext) : "?raw=1";
  const extOrigin = ext ? " " + new URL(ext).origin : "";
  const media = guard ? ' controlslist="nodownload noremoteplayback noplaybackrate" disablepictureinpicture disableremoteplayback' : '';
  let body;
  if (mime.startsWith("video/")) body = '<video src="' + src + '" controls autoplay playsinline preload="metadata"' + media + '></video>';
  else if (mime.startsWith("audio/")) body = '<audio src="' + src + '" controls autoplay preload="metadata"' + media + '></audio>';
  else if (mime.startsWith("image/")) body = '<img src="' + src + '" alt="' + n + '"' + (guard ? ' draggable="false"' : '') + '>';
  else body = '<iframe src="' + src + (guard && mime === "application/pdf" ? '#toolbar=0&amp;navpanes=0' : '') + '" title="' + n + '"></iframe>'; // PDF, text, JSON …
  const nonce = crypto.randomUUID().replace(/-/g, "");
  // From the VPS there is no second copy to fall back to: if it is offline, say so instead of a broken player
  const offline = ext ? 'addEventListener("error",function(e){var t=e.target;if(t&&/^(VIDEO|AUDIO|IMG)$/.test(t.tagName)){var m=document.querySelector("main");if(m)m.innerHTML="<p style=\\"padding:24px;text-align:center;color:#9aa3b8\\">This file could not be loaded: the server it is on may be offline. Try again later.</p>"}},true);' : '';
  const script = '<script nonce="' + nonce + '">' + TAB_TWITCH + offline + (guard ? 'addEventListener("contextmenu",function(e){e.preventDefault()});addEventListener("dragstart",function(e){e.preventDefault()});addEventListener("keydown",function(e){if((e.ctrlKey||e.metaKey)&&(e.key==="s"||e.key==="S"))e.preventDefault()})' : '') + '</script>';
  const pdfScript = PDF_IOS.replace("location.pathname+'?raw=1'", ext ? JSON.stringify(ext).replace(/</g, "\\u003c") : "location.pathname+'?raw=1'");
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + n + '</title><link rel="icon" type="image/svg+xml" href="' + BUNNY_ICON + '"><link rel="alternate icon" href="/favicon.ico">' +
    '<meta name="robots" content="noindex"><meta name="theme-color" content="#050609"><style>' +
    'html,body{height:100%;margin:0}body{display:flex;flex-direction:column;background:#050609;color:#e6e9f2;font:500 14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
    'main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}' +
    'video,img{max-width:100%;max-height:100%;display:block}iframe{width:100%;height:100%;border:0;background:#fff}' +
    'audio{width:min(420px,90vw)}' +
    (guard ? 'video,img,audio{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}img{pointer-events:none}' : '') +
    (pdf ? '#pdf{width:100%;height:100%;overflow:auto;-webkit-overflow-scrolling:touch;background:#0e1118}#pdf .pg{width:min(calc(100% - 16px),900px);margin:8px auto;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.4)}#pdf canvas{display:block;width:100%;height:100%;-webkit-touch-callout:none}' : '') +
    '</style>' + script + '</head><body><main>' + body + '</main>' + (pdf ? '<script type="module" nonce="' + nonce + '">' + pdfScript + '</script>' : '') + '</body></html>';
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": guard ? "private, no-store" : cache, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    // 'self' scripts / workers / connect are only for PDF.js on iPhone / iPad (served from this domain)
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:" + extOrigin + "; media-src 'self'" + extOrigin + "; frame-src 'self'" + extOrigin + "; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'nonce-" + nonce + "'" + (pdf ? " 'self'; worker-src 'self'; connect-src 'self'" + extOrigin + "; font-src data: blob:" : ""),
    "vary": "Sec-Fetch-Dest, Sec-Fetch-Site",
  } });
}

// shortOnly: on LINK_HOST (bunnxr.com, reached through the shortener) only short links are served
// ctx: the request's context; shared files use the edge cache only when it is given
export async function servePublic(request, c, url, { shortOnly, ctx } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  let path;
  try { path = decodeURIComponent(url.pathname.slice(1)); } catch (e) { return plain("Not found", 404); }
  if (!path) return plain("Not found", 404);
  const dl = url.searchParams.get("dl") === "1";

  if (path.indexOf("/") < 0) { // short link: https://HOST/charlie.zip
    const rec = await lookupLink(c, path);
    if (!rec) return plain("This link does not exist or has expired.", 404);
    if (rec.exp && rec.exp * 1000 < Date.now()) { await dropExpired(c, path); return plain("This link has expired.", 410); }
    const cache = rec.exp ? "private, max-age=0, must-revalidate" : "public, max-age=300";
    const raw = url.searchParams.has("raw");
    const fname = rec.key.split("/").pop();
    // Files on Oracle (the VPS drive) are loaded straight from the VPS at a short-lived presigned address,
    // never through Cloudflare: the viewer page points at it, and downloads / embeds are sent to it.
    const onOracle = driveOf(c, rec.key) === "oracle";
    const direct = (disp) => store(c).direct(rec.key, { disposition: disp ? contentDisposition(disp, rec.key) : "", type: viewMime(fname) || "", seconds: 21600 });

    // View links are view-only: the file is handed out only to the viewer page's own player / image / frame
    // (a same-site sub-request), never to a tab, a download (?dl=1 is ignored), another site, curl or a bot.
    // This stops casual saving; it cannot stop someone determined (developer tools, screen recording).
    // On Oracle the page loads the file from the VPS at an address that expires (after 6 hours).
    if (rec.mode === "view") {
      const dest = request.headers.get("sec-fetch-dest") || "", site = request.headers.get("sec-fetch-site") || "";
      if (dest === "document") {
        const page = viewerPage(rec.key, cache, true, onOracle ? await direct("inline") : null);
        if (page) return page;
        // not something a browser can show by itself (e.g. an HTML file): serve it as is, sandboxed
      } else if ((site !== "same-origin" && site !== "none") || !VIEW_DESTS.has(dest)) { // "none": requests made by the browser itself (built-in PDF viewer)
        return plain("This file can only be viewed in the browser, at its link.", 403);
      }
      const res = await streamObject(c, request, rec.key, { dl: false, view: true, cors: true, cache: "private, no-store", edge: true, ctx }); // cors: true also keeps HTML / SVG sandboxed
      res.headers.set("vary", "Sec-Fetch-Dest, Sec-Fetch-Site");
      return res;
    }

    // Someone opened a viewable link in a browser tab: wrap the file in a small page of our own, so the tab
    // carries the site's logo and the file name. The page loads the file itself from ?raw=1. Everything else
    // (video players, <img> embeds, iframes, curl, link-preview bots, ?dl=1) still gets the bare file.
    if (!dl && !raw && rec.mode !== "download" && request.method === "GET" && request.headers.get("sec-fetch-dest") === "document") {
      const page = viewerPage(rec.key, cache, false, onOracle ? await direct("inline") : null);
      if (page) return page;
    }
    // Oracle: everything else (downloads, ?raw=1, embeds, curl) is sent to the VPS for the bytes
    if (onOracle && request.method === "GET") {
      const to = await direct(dl || rec.mode === "download" ? "attachment" : rec.mode === "view" || raw ? "inline" : "");
      return new Response(null, { status: 302, headers: { location: to, "cache-control": "private, no-store", "referrer-policy": "no-referrer", vary: "Sec-Fetch-Dest" } });
    }
    // mode "download" always downloads; "view" opens in the browser (?dl=1 still downloads); no mode = browser decides
    const res = await streamObject(c, request, rec.key, { dl: dl || rec.mode === "download", view: rec.mode === "view" || raw, cors: true, cache, edge: true, ctx });
    res.headers.set("vary", "Sec-Fetch-Dest"); // same URL serves the viewer page to tabs, so caches must keep them apart
    return res;
  }

  if (shortOnly) return plain("Not found", 404);
  const key = path;
  if (!validKey(key, "file") || key.startsWith(".trash/") || isInternal(key)) return plain("Not found", 404);
  const e = url.searchParams.get("e"), s = url.searchParams.get("s");
  const signed = !!(e && s);
  if (signed) {
    const v = await verifyShare(c, key, e, s);
    if (v !== "ok") return plain(v === "expired" ? "This link has expired." : "This link is not valid.", 403);
  } else if (!isPublicKey(c, key)) return plain("Not found", 404);
  return streamObject(c, request, key, { dl, cors: true, cache: signed ? "private, max-age=0, must-revalidate" : "public, max-age=300", edge: true, ctx });
}
