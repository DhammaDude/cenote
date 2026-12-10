import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

// A content-addressed blob store: POST bytes, get back their SHA-256; GET a
// blob by that hash. The hash is the address, so a blob can never be swapped,
// and the raise's on-chain hashes pin which blobs belong to it.
//
// It stores only what the browser hands it: public offering terms, and
// financial documents ENCRYPTED in the browser before upload. It never sees a
// key or a readable document. Swappable for IPFS or any other content store.

export const MAX_BLOB_BYTES = 10 * 1024 * 1024;

const HASH = /^[0-9a-f]{64}$/;

type Next = (err?: unknown) => void;

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain") {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("X-Content-Type-Options", "nosniff");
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

export function blobStore(dir: string) {
  mkdirSync(dir, { recursive: true });
  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    try {
      // Mounted at /api/blobs: req.url is "/" or "/<hash>".
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "POST" && path === "/") {
        const body = await readBody(req);
        if (body === null) return send(res, 413, "too large");
        if (body.length === 0) return send(res, 400, "empty");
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
