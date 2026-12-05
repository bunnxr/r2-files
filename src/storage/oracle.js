// The Oracle driver: s3proxy on the Oracle VPS (vps-drive/ in this repo), reached DIRECTLY, not
// through Cloudflare:
//
//   ${ORACLE_ENDPOINT}/${ORACLE_BUCKET}/<key>     e.g. https://oracles3.bunnxr.com:8443/oracle/<key>
//
// The hostname is "DNS only" (grey cloud), so browsers in India talk to the VPS in Mumbai straight away
// instead of being routed through Cloudflare (some ISPs send that through Singapore). SigV4 authenticates
// every request; browsers only ever get short-lived PRESIGNED addresses from this Worker:
//   uploads  each chunk is PUT straight to the VPS            (mp.target in storage/index.js)
//   links    the viewer page plays / shows the file from it   (src/public.js)
//   the app  previews and downloads load from it               (openUrl in storage/index.js)
// CORS for those browser requests is answered by the VPS's own Caddy (vps-drive/Caddyfile).
import { AwsClient } from "../vendor/aws4fetch.js";
import { encPath, rfc3986 } from "../sigv4.js";
import { makeDriver } from "./s3.js";

export const ORACLE_ROOT = "oracle:/";
const MAX_PART = 1024 ** 3; // straight to the VPS (no Cloudflare body limit); s3proxy takes chunks up to 1 GiB (vps-drive/docker-compose.yml)

const clients = new WeakMap();
const awsOf = (o) => {
  let a = clients.get(o);
  if (!a) { a = new AwsClient({ accessKeyId: o.key, secretAccessKey: o.secret, service: "s3", region: "us-east-1" }); clients.set(o, a); } // s3proxy ignores the region, but it is part of the signature
  return a;
};
const urlOf = (o, key, query) => {
  const qs = query ? Object.keys(query).map((k) => rfc3986(k) + "=" + rfc3986(query[k])).join("&") : "";
  return o.endpoint + "/" + encodeURIComponent(o.bucket) + (key ? "/" + encPath(key) : "") + (qs ? "?" + qs : "");
};

export function oracleDriver(c) {
  const o = c.ORACLE;
  if (!o) return null;
  const aws = awsOf(o);
  return makeDriver({
    id: "oracle",
    label: "Oracle",
    root: ORACLE_ROOT,
    bucket: o.bucket,
    maxPart: MAX_PART,
    unreachable: "Could not reach Oracle. Check that the VPS, s3proxy and its Caddy (port " + (new URL(o.endpoint).port || "443") + ") are running.",
    hideKey: (k) => k.startsWith(".mpus-"), // s3proxy's filesystem backend: unfinished multipart uploads
    async send(method, key, { query, headers, body }) {
      const h = Object.assign({}, headers, { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" }); // bodies are streamed, never hashed
      const req = await aws.sign(urlOf(o, key, query), { method, headers: h, body });
      return fetch(req, { cache: "no-store" });
    },
  });
}

// A presigned address on the VPS (signature in the query), valid for `seconds`.
// query: extra S3 parameters, e.g. { partNumber, uploadId } for an upload chunk, or
// { "response-content-disposition", "response-content-type" } for a file to show or download.
export async function oraclePresign(c, method, key, query, seconds) {
  const o = c.ORACLE;
  const u = new URL(urlOf(o, key, query));
  u.searchParams.set("X-Amz-Expires", String(Math.min(604800, Math.max(60, Math.floor(seconds || 3600)))));
  // No extra headers: in a presigned address every header becomes part of the signature, and a browser
  // only sends Host. The payload is UNSIGNED-PAYLOAD automatically when signing the query for S3.
  const req = await awsOf(o).sign(u.toString(), { method, aws: { signQuery: true } });
  return req.url;
}
