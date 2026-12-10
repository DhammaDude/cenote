// Ported from Hearth (Anarchologic Labs, Crowd-Funding-D-App tests/uploadAuth.test.mjs), run under vitest.
// Upload route checks: a wallet signature over the file fingerprints, key ownership of the address,
// freshness, file type and contents, size, and rate limiting. Pure functions, no network.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import { blake2b } from '@noble/hashes/blake2b';
import { encode } from 'cbor-x';
import {
  RateLimiter,
  addressKeyHashes,
  checkUploadRequest,
  keyOwnsAddress,
  parseHashList,
  safeFileName,
  sniffMatches,
} from './uploadAuth';
import { UPLOAD_MAX_BYTES, buildUploadMessage } from '../src/uploadMessage';

const hex = (u) => Buffer.from(u).toString('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const NOW = 1_800_000_000_000;

function newWallet() {
  const kp = nacl.sign.keyPair();
  const hash = blake2b(kp.publicKey, { dkLen: 28 });
  // CIP-30 hex base address on a test network: header 0x00, payment hash, stake hash.
  const address = '00' + hex(hash) + hex(hash);
  return { kp, address, hash };
}

// What a CIP-30 wallet returns from signData (COSE_Sign1 and COSE_Key), as hex.
function sign(kp, payload) {
  const protectedHeader = Buffer.from(encode(new Map([[1, -8]])));
  const payloadBytes = Buffer.from(payload, 'utf8');
  const sigStructure = Buffer.from(encode(['Signature1', protectedHeader, Buffer.alloc(0), payloadBytes]));
  const sig = nacl.sign.detached(new Uint8Array(sigStructure), kp.secretKey);
  const signature = Buffer.from(encode([protectedHeader, new Map(), payloadBytes, Buffer.from(sig)])).toString('hex');
  const key = Buffer.from(encode(new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(kp.publicKey)]]))).toString('hex');
  return { signature, key };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function goodRequest(wallet = newWallet(), body = PNG, overrides = {}) {
  const hashes = [sha256(body)];
  const timestampMs = NOW;
  const { signature, key } = sign(wallet.kp, buildUploadMessage(timestampMs, hashes));
  return { address: wallet.address, signature, key, timestampMs, hashes, body, fileType: 'image/png', ...overrides };
}

const check = (fields) => checkUploadRequest(fields, NOW, UPLOAD_MAX_BYTES);

test('a correctly signed upload of an allowed file passes', async () => {
  assert.deepEqual(await check(goodRequest()), { ok: true });
});

test('one signature covers a batch: each file in the signed list passes', async () => {
  const w = newWallet();
  const a = PNG;
  const b = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 9, 9, 9]);
  const hashes = [sha256(a), sha256(b)];
  const { signature, key } = sign(w.kp, buildUploadMessage(NOW, hashes));
  const base = { address: w.address, signature, key, timestampMs: NOW, hashes };
  assert.deepEqual(await check({ ...base, body: a, fileType: 'image/png' }), { ok: true });
  assert.deepEqual(await check({ ...base, body: b, fileType: 'application/pdf' }), { ok: true });
});

test('a bech32 address for the same key also passes', async () => {
  const w = newWallet();
  const bytes = Buffer.from(w.address, 'hex');
  // minimal bech32 encoder for the test only
  const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = (vals) => { let c = 1; for (const v of vals) { const t = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((t >>> i) & 1) c ^= gen[i]; } return c >>> 0; };
  const hrp = 'addr_test';
  const words = []; let acc = 0, bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); } }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const exp = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...exp, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check6 = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31);
  const bech = hrp + '1' + [...words, ...check6].map((v) => CH[v]).join('');
  assert.deepEqual(addressKeyHashes(bech), addressKeyHashes(w.address));
  assert.deepEqual(await check(goodRequest(w, PNG, { address: bech })), { ok: true });
  const last = bech[bech.length - 1];
  assert.deepEqual(addressKeyHashes(bech.slice(0, -1) + (last === 'q' ? 'p' : 'q')), []); // a corrupted checksum is rejected
});

test('someone signing with their own key for a victim address is refused', async () => {
  const victim = newWallet();
  const attacker = newWallet();
  const { signature, key } = sign(attacker.kp, buildUploadMessage(NOW, [sha256(PNG)]));
  const res = await check({ address: victim.address, signature, key, timestampMs: NOW, hashes: [sha256(PNG)], body: PNG, fileType: 'image/png' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
});

test('missing wallet proof is refused', async () => {
  for (const o of [{ address: '' }, { signature: '' }, { key: '' }]) {
    const res = await check(goodRequest(newWallet(), PNG, o));
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
  }
});

test('an old or future-dated signature is refused', async () => {
  const w = newWallet();
  for (const ts of [NOW - 6 * 60 * 1000, NOW + 6 * 60 * 1000]) {
    const { signature, key } = sign(w.kp, buildUploadMessage(ts, [sha256(PNG)]));
    const res = await check({ address: w.address, signature, key, timestampMs: ts, hashes: [sha256(PNG)], body: PNG, fileType: 'image/png' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
  }
});

test('a file that was not part of what was signed is refused', async () => {
  const w = newWallet();
  const other = Uint8Array.from([...PNG, 99]);
  const res = await check({ ...goodRequest(w), body: other });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
});

test('a signature made for different fingerprints or a different timestamp does not verify', async () => {
  const w = newWallet();
  const stale = sign(w.kp, buildUploadMessage(NOW - 1000, [sha256(PNG)]));
  const res = await check({ address: w.address, ...stale, timestampMs: NOW, hashes: [sha256(PNG)], body: PNG, fileType: 'image/png' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
});

test('file type rules: disallowed type, mismatched contents, svg, oversize, empty', async () => {
  const w = newWallet();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  let res = await check(goodRequest(w, svg, { fileType: 'image/svg+xml' }));
  assert.equal(res.status, 415);
  res = await check(goodRequest(w, svg, { fileType: 'image/png' })); // claims png, is not
  assert.equal(res.status, 415);
  const exe = Uint8Array.from([0x4d, 0x5a, 1, 2, 3]);
  res = await check(goodRequest(w, exe, { fileType: 'application/pdf' }));
  assert.equal(res.status, 415);
  res = await check(goodRequest(w, exe, { fileType: 'application/x-msdownload' }));
  assert.equal(res.status, 415);
  const big = new Uint8Array(UPLOAD_MAX_BYTES + 1); big.set(PNG);
  res = await check(goodRequest(w, big));
  assert.equal(res.status, 413);
  res = await check(goodRequest(w, new Uint8Array(0)));
  assert.equal(res.status, 400);
});

test('plain text with binary bytes is refused; normal text passes', async () => {
  const w = newWallet();
  const ok = Buffer.from('About this campaign. Plain words.');
  assert.deepEqual(await check(goodRequest(w, ok, { fileType: 'text/plain' })), { ok: true });
  const bad = Uint8Array.from([65, 66, 0, 67]);
  assert.equal((await check(goodRequest(w, bad, { fileType: 'text/plain' }))).status, 415);
});

test('a bad fingerprint list is refused', async () => {
  const w = newWallet();
  const res = await check(goodRequest(w, PNG, { hashes: ['not-a-hash'] }));
  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
});

test('parseHashList accepts 1 to 7 sha256 hex values and nothing else', () => {
  const h = (n) => String(n).repeat(64).slice(0, 64);
  assert.deepEqual(parseHashList(h(1)), [h(1)]);
  assert.equal(parseHashList(undefined), null);
  assert.equal(parseHashList(''), null);
  assert.equal(parseHashList([1, 2, 3, 4, 5, 6, 7].map(h).join(',')).length, 7);
  assert.equal(parseHashList([1, 2, 3, 4, 5, 6, 7, 8].map(h).join(',')), null);
  assert.equal(parseHashList(h(1) + ',zz'), null);
  assert.deepEqual(parseHashList(h(1).toUpperCase()), [h(1)]);
});

test('address key hashes: key and script credentials, enterprise, stake, junk', () => {
  const pay = 'aa'.repeat(28), stake = 'bb'.repeat(28);
  assert.deepEqual(addressKeyHashes('00' + pay + stake), [pay, stake]);   // key/key
  assert.deepEqual(addressKeyHashes('10' + pay + stake), [stake]);         // script payment, key stake
  assert.deepEqual(addressKeyHashes('20' + pay + stake), [pay]);           // key payment, script stake
  assert.deepEqual(addressKeyHashes('30' + pay + stake), []);              // both scripts
  assert.deepEqual(addressKeyHashes('60' + pay), [pay]);                   // enterprise key
  assert.deepEqual(addressKeyHashes('70' + pay), []);                      // enterprise script
  assert.deepEqual(addressKeyHashes('e0' + stake), [stake]);               // stake address (key)
  assert.deepEqual(addressKeyHashes('f0' + stake), []);                    // stake address (script)
  assert.deepEqual(addressKeyHashes('zz'), []);
  assert.deepEqual(addressKeyHashes(''), []);
});

test('a CBOR-wrapped address (what some wallets return) is unwrapped before checking', async () => {
  const w = newWallet();
  const wrapped = '5839' + w.address;   // 0x58 0x39: byte string of 57 bytes
  assert.deepEqual(addressKeyHashes(wrapped), addressKeyHashes(w.address));
  assert.deepEqual(await check(goodRequest(w, PNG, { address: wrapped })), { ok: true });
  const enterprise = '60' + hex(w.hash);
  assert.deepEqual(addressKeyHashes('581d' + enterprise), addressKeyHashes(enterprise));
});

test('keyOwnsAddress needs a 32-byte key whose hash matches', () => {
  const w = newWallet();
  assert.equal(keyOwnsAddress(w.address, w.kp.publicKey), true);
  assert.equal(keyOwnsAddress(w.address, newWallet().kp.publicKey), false);
  assert.equal(keyOwnsAddress(w.address, new Uint8Array(31)), false);
});

test('sniffMatches recognises each allowed type and rejects look-alikes', () => {
  assert.equal(sniffMatches('image/png', PNG), true);
  assert.equal(sniffMatches('image/jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), true);
  assert.equal(sniffMatches('image/gif', Buffer.from('GIF89a')), true);
  assert.equal(sniffMatches('image/webp', Buffer.from('RIFF1234WEBPVP8 ')), true);
  assert.equal(sniffMatches('application/pdf', Buffer.from('%PDF-1.7')), true);
  assert.equal(sniffMatches('application/pdf', Buffer.from('MZ....')), false);
  assert.equal(sniffMatches('image/png', Buffer.from('<html>')), false);
  assert.equal(sniffMatches('video/mp4', Buffer.from('....ftyp')), false);
});

test('rate limiter blocks after the limit and frees up after the window', () => {
  const rl = new RateLimiter(3, 1000);
  assert.equal(rl.allow('a', 0), true);
  assert.equal(rl.allow('a', 1), true);
  assert.equal(rl.allow('a', 2), true);
  assert.equal(rl.allow('a', 3), false);
  assert.equal(rl.allow('b', 3), true);      // other keys are independent
  assert.equal(rl.allow('a', 1500), true);   // window passed
});

test('safeFileName strips paths and control characters and caps the length', () => {
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('C:\\temp\\x.pdf'), 'x.pdf');
  assert.equal(safeFileName('a\u0000b\nc.png'), 'abc.png');
  assert.equal(safeFileName(undefined), 'upload');
  assert.equal(safeFileName('   '), 'upload');
  assert.equal(safeFileName('x'.repeat(300)).length, 100);
});
