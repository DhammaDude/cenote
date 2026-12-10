import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { randomBytes } from "@noble/ciphers/webcrypto";
import { x25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

// Confidential documents, end to end in the browser. See spec/cenote.md §7.
//
// - Each wallet derives an X25519 key pair from a CIP-30 signature over a fixed
//   message. Ed25519 signatures are deterministic, so the same wallet always
//   gets the same key and nothing is stored.
// - The business encrypts its documents with a random key K
//   (XChaCha20-Poly1305) and keeps K sealed to its own key inside the bundle.
// - Approving a backer seals K to the backer's public key (an ephemeral X25519
//   exchange); only that backer can open it.

const KEY_MESSAGE = "Cenote document key v1. Signing this proves nothing and moves no funds.";

export type KeyPair = { secret: Uint8Array; publicKey: string };

export type Cip30Signer = {
  signData(address: string, payload: string): Promise<string | { signature: string; key?: string }>;
  getChangeAddress(): Promise<string>;
};

// From Pulsewave (src/lib/crypto/keys.ts): wallets return signData either as
// a plain hex string or as { signature, key } depending on wallet and version,
// and the derived key pair is cached per address so the wallet asks only once
// per device.
const STORAGE_PREFIX = "cenote_doc_keypair_";

function extractSignatureHex(raw: unknown): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object" && "signature" in raw) {
    const sig = (raw as { signature: unknown }).signature;
    if (typeof sig === "string" && sig.trim()) return sig;
  }
  throw new Error("The wallet returned a signature in a shape Cenote does not recognise");
}

function loadCached(address: string): KeyPair | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + address);
    if (!raw) return null;
    const { secret, publicKey } = JSON.parse(raw) as { secret: string; publicKey: string };
    const pair = { secret: hexToBytes(secret), publicKey };
    return bytesToHex(x25519.getPublicKey(pair.secret)) === publicKey ? pair : null;
  } catch {
    return null;
  }
}

function saveCached(address: string, pair: KeyPair) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(STORAGE_PREFIX + address, JSON.stringify({ secret: bytesToHex(pair.secret), publicKey: pair.publicKey }));
}

/** The wallet's X25519 key pair: cached, or derived from a signature (one wallet prompt). */
export async function deriveKeyPair(api: Cip30Signer): Promise<KeyPair> {
  const address = await api.getChangeAddress();
  const cached = loadCached(address);
  if (cached) return cached;
  const signature = extractSignatureHex(await api.signData(address, bytesToHex(utf8ToBytes(KEY_MESSAGE))));
  const secret = sha256(concatBytes(utf8ToBytes("cenote-x25519-v1"), hexToBytes(signature)));
  const pair = { secret, publicKey: bytesToHex(x25519.getPublicKey(secret)) };
  saveCached(address, pair);
  return pair;
}

function boxKey(shared: Uint8Array, ephemeral: Uint8Array, recipient: Uint8Array) {
  return sha256(concatBytes(utf8ToBytes("cenote-seal-v1"), shared, ephemeral, recipient));
}

/** Seal `message` to `recipientPublicKey`: ephemeral key (32) | nonce (24) | ciphertext. */
export function seal(message: Uint8Array, recipientPublicKey: string): string {
  const recipient = hexToBytes(recipientPublicKey);
  if (recipient.length !== 32) throw new Error("recipient key must be 32 bytes");
  const ephemeralSecret = randomBytes(32);
  const ephemeral = x25519.getPublicKey(ephemeralSecret);
  const key = boxKey(x25519.getSharedSecret(ephemeralSecret, recipient), ephemeral, recipient);
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(message);
  return bytesToHex(concatBytes(ephemeral, nonce, ciphertext));
}

/** Open a sealed box with the recipient's secret key. Throws if it was not for them. */
export function open(sealed: string, keys: KeyPair): Uint8Array {
  const bytes = hexToBytes(sealed);
  if (bytes.length < 32 + 24 + 16) throw new Error("sealed box too short");
  const ephemeral = bytes.slice(0, 32);
  const nonce = bytes.slice(32, 56);
  const recipient = hexToBytes(keys.publicKey);
  const key = boxKey(x25519.getSharedSecret(keys.secret, ephemeral), ephemeral, recipient);
  return xchacha20poly1305(key, nonce).decrypt(bytes.slice(56));
}

/** The document bundle as uploaded. Its SHA-256 is the raise's `docs_hash`. */
export type DocBundle = {
  v: 1;
  name: string;
  type: string;
  nonce: string;
  ciphertext: string;
  /** K sealed to the business's own key, so the business can always re-share it. */
  owner: string;
};

export function encryptDocument(
  file: { name: string; type: string; bytes: Uint8Array },
  owner: KeyPair,
): { bundle: Uint8Array; key: Uint8Array } {
  const key = randomBytes(32);
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(file.bytes);
  const doc: DocBundle = {
    v: 1,
    name: file.name,
    type: file.type || "application/octet-stream",
    nonce: bytesToHex(nonce),
    ciphertext: bytesToHex(ciphertext),
    owner: seal(key, owner.publicKey),
  };
  return { bundle: utf8ToBytes(JSON.stringify(doc)), key };
}

export function parseBundle(bytes: Uint8Array): DocBundle {
  const doc = JSON.parse(new TextDecoder().decode(bytes)) as DocBundle;
  if (doc.v !== 1 || typeof doc.ciphertext !== "string") throw new Error("not a Cenote document");
  return doc;
}

export function decryptDocument(doc: DocBundle, key: Uint8Array): Uint8Array {
  return xchacha20poly1305(key, hexToBytes(doc.nonce)).decrypt(hexToBytes(doc.ciphertext));
}

export const sha256Hex = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
