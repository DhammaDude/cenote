import type { Cip30Api } from "./chain";
import { sha256Hex } from "./crypto";
import { type Deal, dealProblem } from "./deals";
import { type Profile, profileProblem } from "./profile";
import { buildUploadMessage, UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES } from "./uploadMessage";
import { signAgreementHash } from "./wallet";

// The content-addressed blob store (server/blob-store.ts). Every read is
// checked against the hash it was asked for, so a store that misbehaves can
// withhold a blob but never swap one.

export type UploadSigner = Cip30Api;

export type UploadFile = { bytes: Uint8Array; type: "application/json" | "image/png" | "image/jpeg" | "image/webp" | "image/gif" };

/**
 * Upload files in one signed batch: the wallet signs the files' fingerprints
 * and a timestamp once (Hearth's upload flow, see uploadMessage.ts), and the
 * store checks that signature before keeping anything. Returns their hashes.
 */
export async function putBlobs(api: UploadSigner, files: UploadFile[]): Promise<string[]> {
  if (files.length === 0 || files.length > UPLOAD_MAX_FILES) throw new Error();
  for (const f of files) if (f.bytes.length > UPLOAD_MAX_BYTES) throw new Error("A file is larger than 4 MB");
  const hashes = files.map((f) => sha256Hex(f.bytes));
  const address = await api.getChangeAddress();
  const timestamp = Date.now();
  const signed = await signAgreementHash(api, address, buildUploadMessage(timestamp, hashes));
  if (!signed.keyHex) throw new Error("This wallet did not return a verifiable signature; try another wallet");
  for (const [i, f] of files.entries()) {
    const res = await fetch("/api/blobs", {
      method: "POST",
      body: new Uint8Array(f.bytes),
      headers: {
        "content-type": "application/octet-stream",
        "x-cenote-address": address,
        "x-cenote-signature": signed.signatureHex,
        "x-cenote-key": signed.keyHex,
        "x-cenote-timestamp": String(timestamp),
        "x-cenote-hashes": hashes.join(","),
        "x-cenote-filetype": f.type,
      },
    });
    if (!res.ok) throw new Error(`Upload failed: ${(await res.text()) || res.status}`);
    const { hash } = (await res.json()) as { hash: string };
    if (hash !== hashes[i]) throw new Error("The store answered with the wrong hash");
  }
  return hashes;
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
  v: 2;
  name: string;
  summary: string;
  /** What backers get back: a revenue share or a loan, with its numbers. */
  deal: Deal;
  terms: string;
  confidentiality: string;
  /** Optional public showcase: logo, cover, gallery, about text and links. */
  profile?: Profile;
};

export async function getTerms(hash: string): Promise<Terms | null> {
  const bytes = await getBlob(hash);
  if (bytes === null) return null;
  try {
    const terms = JSON.parse(new TextDecoder().decode(bytes)) as Terms;
    if (terms.v !== 2 || !terms.deal || dealProblem(terms.deal) !== null) return null;
    // A malformed showcase is dropped, never shown: the terms themselves still stand.
    if (terms.profile !== undefined && profileProblem(terms.profile) !== null) delete terms.profile;
    return terms;
  } catch {
    return null;
  }
}

export const termsFile = (terms: Terms): UploadFile => ({
  bytes: new TextEncoder().encode(JSON.stringify(terms)),
  type: "application/json",
});
