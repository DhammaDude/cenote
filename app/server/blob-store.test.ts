import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { blake2b } from "@noble/hashes/blake2b";
import { encode } from "cbor-x";
import nacl from "tweetnacl";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildUploadMessage } from "../src/uploadMessage";
import { blobStore, MAX_BLOB_BYTES } from "./blob-store";

let server: Server;
let base = "";
let origin = "";

beforeAll(async () => {
  const store = blobStore(mkdtempSync(join(tmpdir(), "cenote-blobs-")));
  server = createServer((req, res) => {
    if (!req.url?.startsWith("/api/blobs")) return void res.writeHead(404).end();
    req.url = req.url.slice("/api/blobs".length) || "/";
    void store(req, res, () => res.writeHead(500).end());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  base = `${origin}/api/blobs`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// A throwaway wallet and its CIP-30 signData output (as in the ported Hearth test).
function wallet() {
  const kp = nacl.sign.keyPair();
  const h = blake2b(kp.publicKey, { dkLen: 28 });
  return { kp, address: "00" + hex(h) + hex(h) };
}

function sign(kp: nacl.SignKeyPair, payload: string) {
  const protectedHeader = Buffer.from(encode(new Map([[1, -8]])));
  const payloadBytes = Buffer.from(payload, "utf8");
  const sigStructure = Buffer.from(encode(["Signature1", protectedHeader, Buffer.alloc(0), payloadBytes]));
  const sig = nacl.sign.detached(new Uint8Array(sigStructure), kp.secretKey);
  return {
    signature: Buffer.from(encode([protectedHeader, new Map(), payloadBytes, Buffer.from(sig)])).toString("hex"),
    key: Buffer.from(encode(new Map<number, unknown>([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(kp.publicKey)]]))).toString("hex"),
  };
}

function upload(body: Uint8Array, opts: { signedHashes?: string[]; origin?: string; type?: string } = {}) {
  const w = wallet();
  const hashes = opts.signedHashes ?? [sha256(body)];
  const timestamp = Date.now();
  const { signature, key } = sign(w.kp, buildUploadMessage(timestamp, hashes));
  return fetch(base, {
    method: "POST",
    body: new Uint8Array(body),
    headers: {
      origin: opts.origin ?? origin,
      "x-cenote-address": w.address,
      "x-cenote-signature": signature,
      "x-cenote-key": key,
      "x-cenote-timestamp": String(timestamp),
      "x-cenote-hashes": hashes.join(","),
      "x-cenote-filetype": opts.type ?? "application/json",
    },
  });
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("blob store", () => {
  it("stores a signed upload by SHA-256 and serves the same bytes back", async () => {
    const body = json({ v: 1, ciphertext: "00" });
    const res = await upload(body);
    expect(res.status).toBe(201);
    const { hash } = (await res.json()) as { hash: string };
    expect(hash).toBe(sha256(body));
    const back = await fetch(`${base}/${hash}`);
    expect(back.status).toBe(200);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(body);
  });

  it("refuses unsigned, cross-origin, mis-signed and malformed uploads", async () => {
    const body = json({ a: 1 });
    expect((await fetch(base, { method: "POST", body, headers: { origin } })).status).toBe(400);
    expect((await upload(body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await upload(body, { signedHashes: [sha256(json({ other: true }))] })).status).toBe(401);
    expect((await upload(new TextEncoder().encode("not json {"))).status).toBe(415);
    expect((await upload(body, { type: "image/svg+xml" })).status).toBe(415);
  });

  it("refuses bad paths, oversized uploads and other methods", async () => {
    expect((await fetch(`${base}/${"0".repeat(64)}`)).status).toBe(404);
    expect((await fetch(`${base}/../../etc/passwd`)).status).not.toBe(200);
    expect((await fetch(`${base}/${"z".repeat(64)}`)).status).toBe(400);
    const big = await upload(new Uint8Array(MAX_BLOB_BYTES + 1)).catch(() => null);
    expect(big === null || big.status === 413).toBe(true);
    expect((await fetch(`${base}/x`, { method: "DELETE" })).status).toBe(405);
  });
});
