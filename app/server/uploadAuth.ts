// Ported from Hearth (Anarchologic Labs, Crowd-Funding-D-App src/lib/uploadAuth.ts).
// Cenote changes: imports, JSON type check, two non-null assertions for stricter tsconfig.
// Server-side checks for the upload route (api/upload.ts). Pure functions so they can be tested
// without a server. Do not import this file from browser code.
import { decode as cborDecode } from 'cbor-x';
import nacl from 'tweetnacl';
import { blake2b } from '@noble/hashes/blake2b';
import {
  SHA256_HEX,
  UPLOAD_ALLOWED_TYPES,
  UPLOAD_MAX_FILES,
  UPLOAD_SIGNATURE_MAX_AGE_MS,
  buildUploadMessage,
  sha256Hex,
} from '../src/uploadMessage.js';

// ── Address handling (CIP-30 hex or bech32) ──────────────────────────────────

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk >>> 0;
}

/** Decodes a bech32 string (no length limit, as Cardano addresses need). Returns null if invalid. */
function bech32Decode(input: string): Uint8Array | null {
  const str = input.trim();
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) return null;
  const s = str.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length) return null;
  const hrp = s.slice(0, pos);
  const data: number[] = [];
  for (const ch of s.slice(pos + 1)) {
    const v = BECH32_CHARSET.indexOf(ch);
    if (v === -1) return null;
    data.push(v);
  }
  const hrpExpanded = [...hrp].map((c) => c.charCodeAt(0) >> 5)
    .concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  if (bech32Polymod([...hrpExpanded, ...data]) !== 1) return null;
  const words = data.slice(0, -6);
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) return null;
  return new Uint8Array(out);
}

function addressBytes(address: string): Uint8Array | null {
  const a = address.trim();
  if (/^[0-9a-fA-F]+$/.test(a) && a.length % 2 === 0) {
    const raw = hexToBytes(a);
    // Some wallets return the address CBOR-wrapped as a byte string (0x58, length, then the address).
    if (raw.length > 2 && raw[0] === 0x58 && raw[1] === raw.length - 2) return raw.slice(2);
    return raw;
  }
  return bech32Decode(a);
}

/**
 * Key hashes (hex) an address commits to: its payment key hash and/or stake key hash. Script
 * credentials are skipped because a script has no signing key. Empty for anything unparseable.
 */
export function addressKeyHashes(address: string): string[] {
  const b = addressBytes(address);
  if (!b || b.length < 29) return [];
  const type = b[0]! >> 4;
  const hashes: string[] = [];
  if (type <= 7) {
    if ([0, 2, 4, 6].includes(type)) hashes.push(bytesToHex(b.slice(1, 29)));
  }
  if (type <= 3 && b.length >= 57 && [0, 1].includes(type)) hashes.push(bytesToHex(b.slice(29, 57)));
  if (type === 14) hashes.push(bytesToHex(b.slice(1, 29)));
  return hashes;
}

// ── CIP-30 signData verification (COSE_Sign1 + COSE_Key) ────────────────────

function cborHead(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 0x100) return new Uint8Array([(major << 5) | 24, n]);
  if (n < 0x10000) return new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
  return new Uint8Array([(major << 5) | 26, (n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const cborBytes = (b: Uint8Array) => concat([cborHead(2, b.length), b]);
const cborText = (s: string) => { const e = new TextEncoder().encode(s); return concat([cborHead(3, e.length), e]); };

function buildSigStructure(protectedHeader: Uint8Array, payload: Uint8Array): Uint8Array {
  return concat([
    new Uint8Array([0x84]),
    cborText('Signature1'),
    cborBytes(protectedHeader),
    cborBytes(new Uint8Array(0)),
    cborBytes(payload),
  ]);
}

function publicKeyFromCoseKey(key: string): Uint8Array | null {
  try {
    if (!/^[0-9a-fA-F]+$/.test(key) || key.length % 2 !== 0) return null;
    const coseKey = cborDecode(hexToBytes(key));
    let bytes: Uint8Array | undefined;
    if (coseKey instanceof Map) bytes = (coseKey as Map<number, Uint8Array>).get(-2);
    else if (coseKey && typeof coseKey === 'object') {
      bytes = (coseKey as Record<string, Uint8Array>)['-2'] ?? (coseKey as Record<number, Uint8Array>)[-2];
    }
    return bytes ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

/** True if `signature` is a valid COSE_Sign1 over exactly `expectedPayload`, made by the key in `key`. */
function verifyCoseSignature(expectedPayload: string, signature: string, key: string): boolean {
  try {
    if (!/^[0-9a-fA-F]+$/.test(signature) || signature.length % 2 !== 0) return false;
    let decoded = cborDecode(hexToBytes(signature));
    if (decoded && typeof decoded === 'object' && 'value' in decoded) decoded = (decoded as { value: unknown }).value;
    if (!Array.isArray(decoded) || decoded.length < 4) return false;
    const [protectedHeader, , payload, sig] = decoded as [Uint8Array, unknown, Uint8Array, Uint8Array];
    if (new TextDecoder().decode(payload) !== expectedPayload) return false;
    const pub = publicKeyFromCoseKey(key);
    if (!pub || pub.length !== 32) return false;
    return nacl.sign.detached.verify(
      buildSigStructure(new Uint8Array(protectedHeader), new Uint8Array(payload)),
      new Uint8Array(sig),
      pub,
    );
  } catch {
    return false;
  }
}

/** True if the 32-byte public key hashes (blake2b-224) to one of the address's key hashes. */
export function keyOwnsAddress(address: string, pubKey: Uint8Array): boolean {
  if (pubKey.length !== 32) return false;
  const hash = bytesToHex(blake2b(pubKey, { dkLen: 28 }));
  return addressKeyHashes(address).includes(hash);
}

// ── The upload request check ────────────────────────────────────────────────

export interface UploadRequestFields {
  address: string;
  signature: string;
  key: string;
  timestampMs: number;
  hashes: string[];      // fingerprints the wallet signed for
  body: Uint8Array;      // the file bytes received
  fileType: string;      // declared mime type
}

// A plain shape (not a union) so it also narrows correctly when compiled without strict mode.
export interface UploadCheck { ok: boolean; status?: number; error?: string }

const fail = (status: number, error: string): UploadCheck => ({ ok: false, status, error });

/** Parses a comma list of fingerprints; returns null if the list is empty, too long, or malformed. */
export function parseHashList(list: string | undefined): string[] | null {
  if (!list) return null;
  const hashes = list.split(',').map((h) => h.trim().toLowerCase());
  if (hashes.length === 0 || hashes.length > UPLOAD_MAX_FILES) return null;
  return hashes.every((h) => SHA256_HEX.test(h)) ? hashes : null;
}

/** Magic-number check so a file cannot claim to be an image or PDF while being something else. */
export function sniffMatches(fileType: string, bytes: Uint8Array): boolean {
  const starts = (...sig: number[]) => sig.every((v, i) => bytes[i] === v);
  switch (fileType) {
    case 'image/png': return starts(0x89, 0x50, 0x4e, 0x47);
    case 'image/jpeg': return starts(0xff, 0xd8, 0xff);
    case 'image/gif': return starts(0x47, 0x49, 0x46, 0x38);
    case 'image/webp': return starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    case 'application/pdf': return starts(0x25, 0x50, 0x44, 0x46);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return starts(0x50, 0x4b);
    case 'text/plain': return !bytes.subarray(0, 2048).includes(0); // no NUL bytes in the start
    case 'application/json': try { JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); return true; } catch { return false; }
    default: return false;
  }
}

/**
 * Decides whether an upload request may be stored. Order: shape, freshness, file type and
 * contents, fingerprint, signature, then proof that the signing key owns the claimed address.
 */
export async function checkUploadRequest(f: UploadRequestFields, nowMs: number, maxBytes: number): Promise<UploadCheck> {
  if (!f.address || !f.signature || !f.key) return fail(401, 'wallet signature required');
  if (!Number.isFinite(f.timestampMs)) return fail(400, 'bad timestamp');
  if (Math.abs(nowMs - f.timestampMs) > UPLOAD_SIGNATURE_MAX_AGE_MS) return fail(401, 'signature expired, sign again');
  if (!f.hashes.length || f.hashes.length > UPLOAD_MAX_FILES || !f.hashes.every((h) => SHA256_HEX.test(h))) {
    return fail(400, 'bad file fingerprint list');
  }
  if (f.body.length === 0) return fail(400, 'empty file');
  if (f.body.length > maxBytes) return fail(413, 'file too large');
  if (!(UPLOAD_ALLOWED_TYPES as readonly string[]).includes(f.fileType)) return fail(415, 'file type not allowed');
  if (!sniffMatches(f.fileType, f.body)) return fail(415, 'file contents do not match its type');
  const fingerprint = await sha256Hex(f.body);
  if (!f.hashes.includes(fingerprint)) return fail(401, 'file was not part of what you signed');
  if (!verifyCoseSignature(buildUploadMessage(f.timestampMs, f.hashes), f.signature, f.key)) {
    return fail(401, 'signature check failed');
  }
  const pub = publicKeyFromCoseKey(f.key);
  if (!pub || !keyOwnsAddress(f.address, pub)) return fail(401, 'signing key does not belong to that address');
  return { ok: true };
}

// ── Rate limiting (best effort: per server instance) ────────────────────────

export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limit: number, private windowMs: number) {}
  allow(key: string, nowMs: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => nowMs - t < this.windowMs);
    if (recent.length >= this.limit) { this.hits.set(key, recent); return false; }
    recent.push(nowMs);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => nowMs - t < this.windowMs)) this.hits.delete(k);
    return true;
  }
  reset() { this.hits.clear(); }
}

/** Keeps a filename harmless: no path parts or control characters, at most 100 characters. */
export function safeFileName(raw: string | undefined): string {
  const base = (raw ?? 'upload').split(/[\\/]/).pop() ?? 'upload';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
  return cleaned || 'upload';
}
