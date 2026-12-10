import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { UPLOAD_MAX_BYTES } from "../src/uploadMessage.js";
import { checkUploadRequest, parseHashList, RateLimiter } from "./uploadAuth.js";

// A content-addressed blob store: POST bytes, get back their SHA-256; GET a
// blob by that hash. The hash is the address, so a blob can never be swapped,
// and the raise's on-chain hashes pin which blobs belong to it.
//
// It stores only what the browser hands it: public offering terms, and
// financial documents ENCRYPTED in the browser before upload. It never sees a
// key or a readable document.
//
// Uploads use Hearth's upload check (uploadAuth.ts, ported): a fresh wallet
// signature over the fingerprints of the files, made by the key that owns the
// claimed address, an allowed type whose contents match, and a rate limit per
// address and per IP. Same-origin requests only.

export const MAX_BLOB_BYTES = UPLOAD_MAX_BYTES;

const HASH = /^[0-9a-f]{64}$/;

type Next = (err?: unknown) => void;

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain") {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Stored files are anyone's bytes: never let a browser run one as a page on this origin.
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Content-Disposition", "attachment");
  res.setHeader("Cache-Control", status === 200 ? "public, max-age=31536000, immutable" : "no-store");
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BLOB_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const header = (req: IncomingMessage, name: string): string => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};

/** Same check as Hearth's api/upload.ts: the page and the store share an origin. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = header(req, "origin");
  const host = header(req, "host");
  if (!origin || !host) return false;
  try {
    const o = new URL(origin);
    if (o.host === host) return true;
    const local = new Set(["localhost", "127.0.0.1"]);
    return local.has(o.hostname) && local.has(host.split(":")[0] ?? "");
  } catch {
    return false;
  }
}

export function blobStore(dir: string, opts: { now?: () => number } = {}) {
  mkdirSync(dir, { recursive: true });
  // A raise uploads up to 7 files (documents, terms, logo, cover, 3 gallery): 6 raises an hour per wallet.
  const perAddress = new RateLimiter(42, 60 * 60 * 1000);
  const perIp = new RateLimiter(84, 60 * 60 * 1000);
  const now = opts.now ?? Date.now;

  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    try {
      // Mounted at /api/blobs: req.url is "/" or "/<hash>".
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "POST" && path === "/") {
        if (!sameOrigin(req)) return send(res, 403, "cross-origin uploads are not allowed");
        const body = await readBody(req);
        if (body === null) return send(res, 413, "file too large");
        const hashes = parseHashList(header(req, "x-cenote-hashes"));
        if (!hashes) return send(res, 400, "bad file fingerprint list");
        const address = header(req, "x-cenote-address").trim();
        const t = now();
        const check = await checkUploadRequest(
          {
            address,
            signature: header(req, "x-cenote-signature"),
            key: header(req, "x-cenote-key"),
            timestampMs: Number(header(req, "x-cenote-timestamp")),
            hashes,
            body: new Uint8Array(body),
            fileType: header(req, "x-cenote-filetype").toLowerCase(),
          },
          t,
          MAX_BLOB_BYTES,
        );
        if (!check.ok) return send(res, check.status ?? 400, check.error ?? "rejected");
        const ip = req.socket.remoteAddress ?? "unknown";
        if (!perAddress.allow(address, t) || !perIp.allow(ip, t)) return send(res, 429, "too many uploads, try later");
        const hash = createHash("sha256").update(body).digest("hex");
        const file = join(dir, hash);
        if (!existsSync(file)) writeFileSync(file, body);
        return send(res, 201, JSON.stringify({ hash }), "application/json");
      }
      if (req.method === "GET" && path.length === 65) {
        const hash = path.slice(1);
        if (!HASH.test(hash)) return send(res, 400, "bad hash");
        const file = join(dir, hash);
        if (!existsSync(file)) return send(res, 404, "not found");
        return send(res, 200, readFileSync(file), "application/octet-stream");
      }
      return send(res, 405, "method not allowed");
    } catch (err) {
      next(err);
    }
  };
}
