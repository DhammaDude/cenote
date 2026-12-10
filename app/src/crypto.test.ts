import { x25519 } from "@noble/curves/ed25519";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { describe, expect, it } from "vitest";

import {
  decryptDocument,
  encryptDocument,
  type KeyPair,
  open,
  parseBundle,
  seal,
  sha256Hex,
} from "./crypto";

const keyPair = (byte: number): KeyPair => {
  const secret = new Uint8Array(32).fill(byte);
  return { secret, publicKey: bytesToHex(x25519.getPublicKey(secret)) };
};

describe("sealed boxes", () => {
  const business = keyPair(1);
  const backer = keyPair(2);
  const stranger = keyPair(3);

  it("opens only for the recipient", () => {
    const sealed = seal(utf8ToBytes("document key"), backer.publicKey);
    // Fits the on-chain limit of 256 bytes for a 32-byte key: 32 + 24 + 32 + 16.
    expect(seal(new Uint8Array(32), backer.publicKey).length / 2).toBe(104);
    expect(new TextDecoder().decode(open(sealed, backer))).toBe("document key");
    expect(() => open(sealed, stranger)).toThrow();
    expect(() => open(sealed, business)).toThrow();
  });

  it("rejects a tampered box", () => {
    const sealed = seal(utf8ToBytes("document key"), backer.publicKey);
    const flipped = sealed.slice(0, -2) + (sealed.endsWith("00") ? "01" : "00");
    expect(() => open(flipped, backer)).toThrow();
  });
});

describe("document bundles", () => {
  const business = keyPair(1);
  const backer = keyPair(2);

  it("encrypts, re-shares and decrypts a document", () => {
    const file = { name: "financials.pdf", type: "application/pdf", bytes: utf8ToBytes("revenue: 1") };
    const { bundle, key } = encryptDocument(file, business);
    const doc = parseBundle(bundle);
    // The bundle never holds the document in the clear.
    expect(new TextDecoder().decode(bundle)).not.toContain("revenue");
    // The business recovers K from its own sealed copy, then seals it to a backer.
    const recovered = open(doc.owner, business);
    expect(bytesToHex(recovered)).toBe(bytesToHex(key));
    const forBacker = seal(recovered, backer.publicKey);
    const plain = decryptDocument(doc, open(forBacker, backer));
    expect(new TextDecoder().decode(plain)).toBe("revenue: 1");
    expect(sha256Hex(bundle)).toMatch(/^[0-9a-f]{64}$/);
  });
});
