// The blob store for the hosted site, on Netlify Blobs. Same rules as the local
// store (app/server/blob-store.ts): content-addressed, so a blob can never be
// swapped; it holds only public terms and documents encrypted in the browser;
// uploads need a fresh wallet signature over the files' fingerprints (Hearth's
// upload check, app/server/uploadAuth.ts), come from the same origin, and are
// rate limited per address and per IP (per function instance).
import { createHash, webcrypto } from "node:crypto";

import { getStore } from "@netlify/blobs";

import { checkUploadRequest, parseHashList, RateLimiter } from "../../app/server/uploadAuth.ts";
import { UPLOAD_MAX_BYTES } from "../../app/src/uploadMessage.ts";

// The upload check hashes with Web Crypto (globalThis.crypto.subtle), which the
// functions runtime may not expose globally; Node's own implementation is the same API.
if (!(globalThis as { crypto?: unknown }).crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

const HASH = /^[0-9a-f]{64}$/;
// A raise uploads up to 7 files (documents, terms, logo, cover, 3 gallery): 6 raises an hour per wallet.
const perAddress = new RateLimiter(42, 60 * 60 * 1000);
const perIp = new RateLimiter(84, 60 * 60 * 1000);

const reply = (status: number, body: BodyInit | null, type = "text/plain") =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      // Stored files are anyone's bytes: never let a browser run one as a page on this origin.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "attachment",
      "Cache-Control": status === 200 ? "public, max-age=31536000, immutable" : "no-store",
    },
  });

function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export default async (req: Request, context: { ip?: string }): Promise<Response> => {
  const store = getStore({ name: "cenote-blobs", consistency: "strong" });
  // "/api/blobs" (upload) or "/api/blobs/<hash>" (read); the last segment decides.
  const last = new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "";
  const path = last === "blobs" ? "" : last;

  if (req.method === "GET" && path !== "") {
    if (!HASH.test(path)) return reply(400, `bad hash`);
    const blob = await store.get(path, { type: "arrayBuffer" });
    if (blob === null) return reply(404, "not found");
    return reply(200, blob, "application/octet-stream");
  }

  if (req.method === "POST" && path === "") {
    if (!sameOrigin(req)) return reply(403, "cross-origin uploads are not allowed");
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > UPLOAD_MAX_BYTES) return reply(413, "file too large");
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.length > UPLOAD_MAX_BYTES) return reply(413, "file too large");
    const hashes = parseHashList(req.headers.get("x-cenote-hashes") ?? "");
    if (!hashes) return reply(400, "bad file fingerprint list");
    const address = (req.headers.get("x-cenote-address") ?? "").trim();
    const now = Date.now();
    const check = await checkUploadRequest(
      {
        address,
        signature: req.headers.get("x-cenote-signature") ?? "",
        key: req.headers.get("x-cenote-key") ?? "",
        timestampMs: Number(req.headers.get("x-cenote-timestamp")),
        hashes,
        body,
        fileType: (req.headers.get("x-cenote-filetype") ?? "").toLowerCase(),
      },
      now,
      UPLOAD_MAX_BYTES,
    );
    if (!check.ok) return reply(check.status ?? 400, check.error ?? "rejected");
    const ip = context.ip ?? req.headers.get("x-nf-client-connection-ip") ?? "unknown";
    if (!perAddress.allow(address, now) || !perIp.allow(ip, now)) return reply(429, "too many uploads, try later");
    const hash = createHash("sha256").update(body).digest("hex");
    if ((await store.getMetadata(hash)) === null) {
      await store.set(hash, body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer);
    }
    return reply(201, JSON.stringify({ hash }), "application/json");
  }

  return reply(405, "method not allowed");
};

export const config = { path: ["/api/blobs", "/api/blobs/*"] };
