import { sha256Hex } from "./crypto";

// The content-addressed blob store (server/blob-store.ts). Every read is
// checked against the hash it was asked for, so a store that misbehaves can
// withhold a blob but never swap one.

export async function putBlob(bytes: Uint8Array): Promise<string> {
  const res = await fetch("/api/blobs", { method: "POST", body: new Uint8Array(bytes) });
  if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  const { hash } = (await res.json()) as { hash: string };
  if (hash !== sha256Hex(bytes)) throw new Error("The store answered with the wrong hash");
  return hash;
}

export async function getBlob(hash: string): Promise<Uint8Array | null> {
  const res = await fetch(`/api/blobs/${hash}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256Hex(bytes) !== hash) throw new Error("The stored file does not match its hash");
  return bytes;
}

/** Public offering terms. Their SHA-256 is the raise's `terms_hash`. */
export type Terms = {
  v: 1;
  name: string;
  summary: string;
  /** Share of revenue the business commits to pay out, in percent. */
  revenueSharePct: number;
  /** How often payouts are planned, in plain words. */
  payoutSchedule: string;
  terms: string;
  confidentiality: string;
};

export async function getTerms(hash: string): Promise<Terms | null> {
  const bytes = await getBlob(hash);
  if (bytes === null) return null;
  try {
    const terms = JSON.parse(new TextDecoder().decode(bytes)) as Terms;
    return terms.v === 1 ? terms : null;
  } catch {
    return null;
  }
}

export async function putTerms(terms: Terms): Promise<string> {
  return putBlob(new TextEncoder().encode(JSON.stringify(terms)));
}
