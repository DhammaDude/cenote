import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { blobStore, MAX_BLOB_BYTES } from "./blob-store";

let server: Server;
let base = "";

beforeAll(async () => {
  const store = blobStore(mkdtempSync(join(tmpdir(), "cenote-blobs-")));
  server = createServer((req, res) => {
    if (!req.url?.startsWith("/api/blobs")) return void res.writeHead(404).end();
    req.url = req.url.slice("/api/blobs".length) || "/";
    void store(req, res, () => res.writeHead(500).end());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/blobs`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("blob store", () => {
  it("stores by SHA-256 and serves the same bytes back", async () => {
    const body = new TextEncoder().encode("encrypted bundle");
    const res = await fetch(base, { method: "POST", body });
    expect(res.status).toBe(201);
    const { hash } = (await res.json()) as { hash: string };
    expect(hash).toBe(createHash("sha256").update(body).digest("hex"));
    const back = await fetch(`${base}/${hash}`);
    expect(back.status).toBe(200);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(body);
  });

  it("refuses bad paths, empty and oversized uploads", async () => {
    expect((await fetch(`${base}/${"0".repeat(64)}`)).status).toBe(404);
    expect((await fetch(`${base}/../../etc/passwd`)).status).not.toBe(200);
    expect((await fetch(`${base}/${"z".repeat(64)}`)).status).toBe(400);
    expect((await fetch(base, { method: "POST", body: new Uint8Array(0) })).status).toBe(400);
    const big = await fetch(base, { method: "POST", body: new Uint8Array(MAX_BLOB_BYTES + 1) }).catch(() => null);
    expect(big === null || big.status === 413).toBe(true);
    expect((await fetch(`${base}/x`, { method: "DELETE" })).status).toBe(405);
  });
});
