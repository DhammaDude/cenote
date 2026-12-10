// Ported from Hearth (Anarchologic Labs, Crowd-Funding-D-App src/lib/uploadMessage.ts).
// Cenote changes: message prefix cenote-upload, JSON allowed.
// Shared by the browser (to build what the wallet signs) and the upload route (to rebuild and verify it).
// Keep this file free of server-only imports so it stays small in the browser bundle.

/** Most files in one signed upload batch. */
export const UPLOAD_MAX_FILES = 7; // Cenote: documents, terms, logo, cover and up to 3 gallery pictures, under one signature.

/**
 * Largest single file. Vercel serverless functions reject request bodies over 4.5 MB, so the old
 * "10 MB" promise on the Create page could never be met; 4 MB leaves room for headers.
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

/** A signed upload request is accepted for this long after its timestamp. */
export const UPLOAD_SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000;

/** Mime types the upload route accepts. SVG is excluded on purpose (it can carry scripts). */
export const UPLOAD_ALLOWED_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  // Cenote: public terms and encrypted document bundles are JSON.
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;

export const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The exact text the wallet signs. It names the purpose, a timestamp and the fingerprints of the
 * files being uploaded, so a signature cannot be reused for different files or for anything else.
 */
export function buildUploadMessage(timestampMs: number, fileHashes: string[]): string {
  return `cenote-upload:v1:${timestampMs}:${fileHashes.join(',')}`;
}

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
