// Everything served on PUBLIC_HOST (for example r2.bunnxr.com):
//   https://HOST/<name>                          short link (see links.js), optionally expiring
//   https://HOST/<folder>/<file>                 files inside a PUBLIC_FOLDERS folder
//   https://HOST/<folder>/<file>?e=<unix>&s=<sig>  older signed links (still honoured)
// The Worker checks the rules, then streams the file from where it lives: R2, or Zenith for paths
// starting with "zenith:/" (range requests work, so video seeks). Nothing is buffered.
import { validKey, isInternal, viewMime } from "./util.js";
import { encPath } from "./sigv4.js";
import { store } from "./storage/index.js";
import { contentDisposition } from "./uploads.js";
import { lookupLink, dropExpired } from "./links.js";
import { edgeOn, serveChunked, PIECE } from "./edge.js";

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
//  Edge cache for shared files (pieces, filling, read-ahead and the cache log: src/edge.js). Files of
//  every size are served from 8 MiB pieces kept in the cache of the viewer's data centre; missing
//  pieces are read from storage in parallel and cached on the way. Keys carry the file's ETag, so a
//  changed file is never served stale. Range (206), If-Range and If-None-Match (304) are answered here.
//  The link rules (expiry, view-only checks, public folders, signed links) run in servePublic before
//  this, on every request. Any cache error: served from storage as before.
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
  let res, edgeState = "";
  // GET and HEAD of a shared file: served from the piece cache of this data centre (src/edge.js).
  // (A HEAD gets the same headers, so `curl -I` shows x-edge-cache too.)
  let on = false;
  if (edge && ctx && (request.method === "GET" || request.method === "HEAD") && !h["if-match"] && typeof caches !== "undefined") {
    try { on = await edgeOn(c, key); } catch (err) { on = false; } // false also for files in a folder that is never cached
  }
  if (on) {
    let head = null;
    try { head = await store(c).head(key); } catch (err) { /* served from storage below, as before */ }
    if (head && head.status === 404) return plain("Not found", 404);
    try {
      const etag = head && head.ok ? head.headers.get("etag") || "" : "";
      const size = head && head.ok ? Number(head.headers.get("content-length")) : 0;
      if (etag && size > 0) {
        // the browser's copy is current
        if (h["if-none-match"] && h["if-none-match"].split(",").map((s) => s.trim()).some((t) => t === "*" || t === etag)) {
          return new Response(null, { status: 304, headers: { etag, "cache-control": cache } });
        }
        // If-Range with an old version: send the whole (new) file instead of the range
        const range = h.range && (!h["if-range"] || h["if-range"] === etag) ? h.range : "";
        const meta = { etag, size, type: head.headers.get("content-type") || "", modified: head.headers.get("last-modified") || "" };
        const r = await serveChunked(c, request, ctx, key, meta, range);
        if (r) { res = r; edgeState = r.headers.get("x-edge-cache") || ""; }
      }
    } catch (err) { res = undefined; edgeState = ""; }
  }
  if (!res) {
    try { res = await store(c).get(key, { method: request.method === "HEAD" ? "HEAD" : "GET", headers: h, query }); } catch (err) { return plain("Storage is unavailable.", 502); }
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
function viewerPage(key, cache, guard) {
  const name = key.split("/").pop(), mime = viewMime(name);
  if (!mime || /^text\/html/.test(mime)) return null; // HTML files show themselves (sandboxed)
  const pdf = mime === "application/pdf";
  const n = escHtml(name);
  const media = guard ? ' controlslist="nodownload noremoteplayback noplaybackrate" disablepictureinpicture disableremoteplayback' : '';
  let body;
  if (mime.startsWith("video/")) body = '<video src="?raw=1" controls autoplay playsinline preload="metadata"' + media + '></video>';
  else if (mime.startsWith("audio/")) body = '<audio src="?raw=1" controls autoplay preload="metadata"' + media + '></audio>';
  else if (mime.startsWith("image/")) body = '<img src="?raw=1" alt="' + n + '"' + (guard ? ' draggable="false"' : '') + '>';
  else body = '<iframe src="?raw=1' + (guard && mime === "application/pdf" ? '#toolbar=0&amp;navpanes=0' : '') + '" title="' + n + '"></iframe>'; // PDF, text, JSON …
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const script = '<script nonce="' + nonce + '">' + TAB_TWITCH + (guard ? 'addEventListener("contextmenu",function(e){e.preventDefault()});addEventListener("dragstart",function(e){e.preventDefault()});addEventListener("keydown",function(e){if((e.ctrlKey||e.metaKey)&&(e.key==="s"||e.key==="S"))e.preventDefault()})' : '') + '</script>';
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + n + '</title><link rel="icon" type="image/svg+xml" href="' + BUNNY_ICON + '"><link rel="alternate icon" href="/favicon.ico">' +
    '<meta name="robots" content="noindex"><meta name="theme-color" content="#050609"><style>' +
    'html,body{height:100%;margin:0}body{display:flex;flex-direction:column;background:#050609;color:#e6e9f2;font:500 14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
    'main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}' +
    'video,img{max-width:100%;max-height:100%;display:block}iframe{width:100%;height:100%;border:0;background:#fff}' +
    'audio{width:min(420px,90vw)}' +
    (guard ? 'video,img,audio{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}img{pointer-events:none}' : '') +
    (pdf ? '#pdf{width:100%;height:100%;overflow:auto;-webkit-overflow-scrolling:touch;background:#0e1118}#pdf .pg{width:min(calc(100% - 16px),900px);margin:8px auto;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.4)}#pdf canvas{display:block;width:100%;height:100%;-webkit-touch-callout:none}' : '') +
    '</style>' + script + '</head><body><main>' + body + '</main>' + (pdf ? '<script type="module" nonce="' + nonce + '">' + PDF_IOS + '</script>' : '') + '</body></html>';
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": guard ? "private, no-store" : cache, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    // 'self' scripts / workers / connect are only for PDF.js on iPhone / iPad (served from this domain)
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'nonce-" + nonce + "'" + (pdf ? " 'self'; worker-src 'self'; connect-src 'self'; font-src data: blob:" : ""),
    "vary": "Sec-Fetch-Dest, Sec-Fetch-Site",
  } });
}

// ---------------------------------------------------------------------
//  Download page for Download links opened in a browser tab: a multi-connection downloader.
//  A browser downloads a file over ONE connection, and on a long route (India ⇄ Singapore) that one
//  connection is the limit. This page fetches the file as PIECE-sized ranges over CONN connections at
//  once (each range is exactly one cached piece, so every request is one cache read: src/edge.js),
//  retries a failed piece (with back-off), gives a straggler a second request once every piece has
//  been started (2.5x slower than the typical piece, at least 2.5 s; the first copy to finish wins),
//  and saves the result:
//    - Chrome / Edge: written straight to disk as pieces arrive (File System Access), any size;
//    - other browsers: put together in memory and saved (up to BLOB_MAX), else a normal download.
//  "Normal download" (?direct=1) is the plain single-connection download, also the fallback.
// ---------------------------------------------------------------------
const BUNNY_SVG = '<svg viewBox="2.5 2 35 35" width="56" height="56" fill="none" stroke="#8191dd" stroke-width="2.8" stroke-linecap="round" aria-hidden="true"><path d="M15 24C9 14 11 3 16 4C20 5 19 15 19 24"/><path d="M25 24C31 14 29 3 24 4C20 5 21 15 21 24"/><rect x="9" y="24" width="22" height="11" rx="5.5"/></svg>';
const fmtSize = (n) => { const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + " " + u[i]; };
const DOWNLOADER = "const $=(i)=>document.getElementById(i);" +
  "const fmt=(n)=>{const u=['B','KB','MB','GB','TB'];let i=0;while(n>=1024&&i<4){n/=1024;i++}return (i?n.toFixed(1):n)+' '+u[i]};" +
  "const tm=(s)=>!isFinite(s)||s<0?'':s<60?Math.ceil(s)+' s':s<3600?Math.floor(s/60)+' min '+Math.ceil(s%60)+' s':Math.floor(s/3600)+' h '+Math.floor(s%3600/60)+' min';" +
  "const sleep=(ms)=>new Promise((ok)=>setTimeout(ok,ms));" +
  "const SRC=location.pathname+'?dl=1&direct=1';" +
  "const mobile=/iPhone|iPad|iPod|Android/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);" +
  "const BLOB_MAX=mobile?256*1048576:1024*1048576;" +
  "let busy=false;" +
  "$('go').onclick=async()=>{if(busy)return;busy=true;$('go').disabled=true;" +
  "let w=null,parts=null;" +
  "if(window.showSaveFilePicker){try{const h=await showSaveFilePicker({suggestedName:NAME});w=await h.createWritable()}catch(e){if(e&&e.name==='AbortError'){busy=false;$('go').disabled=false;return}w=null}}" +
  "if(!w){if(SIZE<=BLOB_MAX)parts=[];else{location.href=SRC;return}}" +
  // live: pieces being fetched (i -> { t0, got: bytes per attempt, ctrls, done, hedged }); durs: finished piece times
  "const total=Math.ceil(SIZE/PIECE);let next=0,failed=null,doneBytes=0;const live=new Map(),durs=[];" +
  "const median=()=>{if(!durs.length)return 0;const s=[...durs].sort((a,b)=>a-b);return s[s.length>>1]};" +
  "const shown=()=>{let b=doneBytes;for(const p of live.values())if(!p.done)b+=Math.max(0,...p.got);return b};" +
  "const t0=performance.now(),hist=[[t0,0]];" +
  "$('bar').hidden=false;$('go').textContent='Downloading…';" +
  "const paint=()=>{const now=performance.now(),bytes=shown();hist.push([now,bytes]);while(hist.length>2&&now-hist[0][0]>3000)hist.shift();" +
  "const sp=(bytes-hist[0][1])/Math.max(.001,(now-hist[0][0])/1000);" +
  "$('fill').style.width=(bytes/SIZE*100).toFixed(1)+'%';" +
  "$('st').textContent=fmt(bytes)+' of '+fmt(SIZE)+'  ·  '+fmt(sp)+'/s'+(sp>0&&bytes<SIZE?'  ·  '+tm((SIZE-bytes)/sp)+' left':'')};" +
  "const timer=setInterval(paint,250);" +
  // one request for piece i (attempt slot k: 0 = normal, 1 = duplicate); resolves with the bytes
  "const attempt=async(i,p,k)=>{const s=i*PIECE,e=Math.min(SIZE,s+PIECE)-1,len=e-s+1,ctrl=new AbortController();p.ctrls.push(ctrl);p.got[k]=0;" +
  "const r=await fetch(SRC,{headers:{Range:'bytes='+s+'-'+e},cache:'no-store',signal:ctrl.signal});" +
  "if(r.status!==206&&!(r.status===200&&s===0&&len===SIZE))throw new Error('HTTP '+r.status);" +
  "const rd=r.body.getReader(),buf=new Uint8Array(len);let off=0;" +
  "for(;;){const x=await rd.read();if(x.done)break;if(off+x.value.length>len)throw new Error('too long');buf.set(x.value,off);off+=x.value.length;p.got[k]=off}" +
  "if(off!==len)throw new Error('short');return buf};" +
  // the first finished copy of a piece is kept; the other request is cancelled
  "const commit=async(i,p,buf)=>{if(p.done)return;p.done=true;for(const c of p.ctrls)try{c.abort()}catch(e){}" +
  "live.delete(i);durs.push(performance.now()-p.t0);doneBytes+=buf.length;" +
  "if(w)await w.write({type:'write',position:i*PIECE,data:buf});else parts[i]=buf};" +
  // a piece with retries (slow back-off), unless a duplicate finished it first
  "const run=async(i)=>{const p={t0:performance.now(),got:[],ctrls:[],done:false,hedged:false};live.set(i,p);" +
  "for(let a=1;;a++){try{const buf=await attempt(i,p,0);await commit(i,p,buf);return}" +
  "catch(err){if(p.done)return;p.got[0]=0;if(a>=5){failed=failed||err;return}await sleep(400*a*a)}}};" +
  // straggler: once every piece has been started, a piece far slower than usual gets a second request
  "const hedge=async(i,p)=>{try{const buf=await attempt(i,p,1);await commit(i,p,buf)}catch(e){p.got[1]=0}};" +
  "const lane=async()=>{for(;;){if(failed)return;" +
  "if(next<total){await run(next++);continue}" +
  "const now=performance.now(),lim=Math.max(2500,median()*2.5);let pick=null;" +
  "for(const [i,p] of live)if(!p.done&&!p.hedged&&now-p.t0>lim&&(!pick||p.t0<pick[1].t0))pick=[i,p];" +
  "if(pick){pick[1].hedged=true;await hedge(pick[0],pick[1]);continue}" +
  "if(![...live.values()].some((p)=>!p.done))return;await sleep(200)}};" +
  "try{await Promise.all(Array.from({length:Math.min(CONN,total)},()=>lane().catch((e)=>{failed=failed||e})));if(failed)throw failed;" +
  "if(w)await w.close();else{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(parts,{type:TYPE||'application/octet-stream'}));a.download=NAME;document.body.appendChild(a);a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000)}" +
  "clearInterval(timer);paint();const secs=Math.max(.1,(performance.now()-t0)/1000);" +
  "$('go').textContent='Done';$('st').textContent='Saved '+fmt(SIZE)+' in '+tm(secs)+'  ·  average '+fmt(SIZE/secs)+'/s'}" +
  "catch(err){clearInterval(timer);for(const p of live.values())for(const c of p.ctrls)try{c.abort()}catch(e){}try{if(w)await w.abort()}catch(e){}" +
  "$('go').textContent='Try again';$('go').disabled=false;busy=false;" +
  "$('st').textContent='Stopped: '+(err&&err.message||err)+'. Try again, or use the normal download.'}};";

function downloadPage(key, size, type) {
  const name = key.split("/").pop();
  const n = escHtml(name);
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const data = "const NAME=" + JSON.stringify(name).replace(/</g, "\\u003c") + ",SIZE=" + size + ",TYPE=" + JSON.stringify(type || "").replace(/</g, "\\u003c") + ",PIECE=" + PIECE + ",CONN=8;";
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + n + '</title><link rel="icon" type="image/svg+xml" href="' + BUNNY_ICON + '"><link rel="alternate icon" href="/favicon.ico">' +
    '<meta name="robots" content="noindex"><meta name="theme-color" content="#050609"><style>' +
    'html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#050609;color:#e6e9f2;font:500 15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px;box-sizing:border-box}' +
    'main{width:min(440px,100%);text-align:center}h1{font-size:18px;font-weight:650;margin:14px 0 4px;word-break:break-word}.sz{margin:0 0 22px;color:#9aa3b8}' +
    'button{width:100%;height:48px;border:0;border-radius:999px;background:#1a37c2;color:#fff;font:600 16px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}button:disabled{opacity:.75;cursor:default}button:not(:disabled):hover{filter:brightness(1.12)}' +
    '#bar{height:6px;border-radius:99px;background:#1c2030;margin:18px 0 10px;overflow:hidden}#fill{height:100%;width:0;background:#8191dd;transition:width .25s}' +
    '#st{min-height:20px;margin:0;color:#9aa3b8;font-size:13px;font-variant-numeric:tabular-nums}a{display:inline-block;margin-top:18px;color:#8191dd;font-size:13px;text-decoration:none}a:hover{text-decoration:underline}' +
    '</style><script nonce="' + nonce + '">' + TAB_TWITCH + '</script></head><body><main>' + BUNNY_SVG +
    '<h1>' + n + '</h1><p class="sz">' + fmtSize(size) + '</p>' +
    '<button id="go" type="button">Download</button><div id="bar" hidden><div id="fill"></div></div><p id="st"></p>' +
    '<a href="?dl=1&amp;direct=1">Normal download</a></main>' +
    '<script nonce="' + nonce + '">' + data + DOWNLOADER + '</script></body></html>';
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'nonce-" + nonce + "'",
    vary: "Sec-Fetch-Dest",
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

    // View links are view-only: the file is handed out only to the viewer page's own player / image / frame
    // (a same-site sub-request), never to a tab, a download (?dl=1 is ignored), another site, curl or a bot.
    // This stops casual saving; it cannot stop someone determined (developer tools, screen recording).
    if (rec.mode === "view") {
      const dest = request.headers.get("sec-fetch-dest") || "", site = request.headers.get("sec-fetch-site") || "";
      if (dest === "document") {
        const page = viewerPage(rec.key, cache, true);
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
      const page = viewerPage(rec.key, cache);
      if (page) return page;
    }
    // A download opened in a browser tab: the multi-connection download page (downloadPage below), which
    // fetches the file in pieces over several connections at once. ?direct=1 is the plain single download
    // it falls back to; download tools and scripts (no Sec-Fetch-Dest: document) get the file directly.
    if ((dl || rec.mode === "download") && !url.searchParams.has("direct") && request.method === "GET" && request.headers.get("sec-fetch-dest") === "document") {
      let head = null;
      try { head = await store(c).head(rec.key); } catch (e) { /* plain download below */ }
      if (head && head.ok && Number(head.headers.get("content-length")) > 0) return downloadPage(rec.key, Number(head.headers.get("content-length")), head.headers.get("content-type") || "");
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
