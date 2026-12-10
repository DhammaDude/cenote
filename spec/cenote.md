# Cenote protocol specification

Cenote is community investment crowdfunding on Cardano. A business raises ADA
from many backers. Backers receive share tokens. When the business earns
revenue, it deposits a payout and every share token claims its slice, enforced
by the contract. Before backing, a backer can sign the business's
confidentiality terms on chain and, once the business approves, read its
financial documents, which stay encrypted for everyone else.

Everything lives on chain. The app is a window onto the contract; if it went
away, every raise, refund and claim would still work.

## 1. Actors

| Actor | Who | Can |
|---|---|---|
| Business | the key hash in a raise's datum | create a raise, cancel it before the deadline, withdraw a full raise, deposit payouts, approve backers' document access |
| Backer | anyone | back an open raise, refund a failed or cancelled raise, claim payouts, sign a raise's terms, close their own agreement |
| Protocol | the Settings owner and the fee address (validator parameters) | pause new money coming in; receive the protocol fee on each successful raise |

## 2. One script

All logic is one Aiken multi-validator, `cenote`, with a `mint` and a `spend`
handler. Its hash is both the policy id of every Cenote token and the payment
credential of the Cenote address. Every Cenote UTxO sits at exactly
`Address { payment: Script(cenote), stake: None }`.

Parameters (fixed per deployment):

- `settings_policy`, `settings_token_name`: the contracts-library Settings
  instance whose `pause_protocol` flag gates new money.
- `fee_bps`: protocol fee in basis points (at most 1000), taken once, on a
  successful withdrawal.
- `fee_address`: where the fee goes.

## 3. Identity and tokens

A raise's id is `blake2b_224(cbor(seed))`, where `seed` is an output reference
the creation transaction spends. Spending a UTxO can only happen once, so ids
are unique.

All asset names are one tag byte, then the 28-byte id, then for some a 2-byte
big-endian round number:

| Token | Name | Quantity | Lives in |
|---|---|---|---|
| Raise state | `"S" ++ id` | 1, ever | the raise UTxO |
| Share, round r | `"H" ++ id ++ r` | one per share | backers' wallets |
| Payout, round r | `"P" ++ id ++ r` | 1 per round | the round-r payout UTxO |
| Agreement | `"A" ++ id` | 1 per agreement | an agreement UTxO |

A Cenote UTxO is genuine only if it holds the matching state, payout or
agreement token. Tokens of this policy can only be minted in the transactions
below, so a UTxO someone sends to the address by hand, without the token, is
ignored by the app and cannot satisfy any check.

## 4. Datums

```
Raise {
  id, business: VerificationKeyHash,
  goal: Int,            -- lovelace; also the cap
  share_price: Int,     -- lovelace per share; goal % share_price == 0
  deadline: POSIXTime,
  terms_hash: ByteArray,   -- 32 bytes: offering terms + confidentiality agreement
  docs_hash: ByteArray,    -- 32 bytes: the encrypted financial document bundle
  raised: Int,
  status: Open | Funded | Cancelled,
  rounds: Int,          -- payout rounds deposited so far
}

Payout { id, round: Int, per_share: Int }

Agreement {
  id, backer: VerificationKeyHash,
  backer_key: ByteArray,     -- 32-byte X25519 public key for sealed boxes
  terms_hash: ByteArray,     -- must equal the raise's terms_hash when signed
  sealed_key: Option<ByteArray>,  -- the document key, sealed to backer_key
}
```

## 5. Transactions

Every spend checks, before anything else:

- exactly one input in the transaction comes from the Cenote script
  (blocks double satisfaction and cross-raise batching);
- the full set of Cenote tokens minted or burned equals exactly what the action
  expects (no extra minting can ride along);
- every continuation output goes back to the same address, with an inline
  datum, no reference script, and exactly the expected non-ADA value (no junk
  tokens can be added to bloat a UTxO).

| Action | Who signs | When | Effect |
|---|---|---|---|
| Create | business | not paused; before the deadline | spend `seed`, mint `S++id`, lock the Raise with `raised = 0`, `Open`, `rounds = 0` |
| Back(n) | anyone | not paused; `Open`; whole validity range before the deadline | add `n * share_price` to the raise, `raised += n * share_price <= goal`, mint `n` round-0 shares |
| Cancel | business | `Open`; before the deadline | status `Cancelled`; nothing else changes |
| Withdraw | business | `Open`; `raised == goal` | status `Funded`; the raise keeps only its own min-ADA; `fee = raised * fee_bps / 10000` goes to `fee_address` |
| Refund(n) | anyone | `Cancelled`, or `Open` and the whole validity range after the deadline with `raised < goal` | burn `n` round-0 shares, remove exactly `n * share_price` from the raise |
| Deposit(p) | business | not paused; `Funded` | `rounds += 1`; mint `P++id++r` for `r = old rounds`; create a payout UTxO holding at least `p * goal / share_price` lovelace |
| Claim(n) | anyone | always | burn `n` round-r shares, mint `n` round-(r+1) shares, remove exactly `n * p` from the payout UTxO |
| Sign | backer | raise not `Cancelled` | mint `A++id`, create an Agreement whose `terms_hash` equals the raise's (read as a reference input) |
| Approve(k) | business of that raise | always | set `sealed_key = Some(k)` on one agreement; nothing else changes |
| CloseAgreement | that backer | always | burn `A++id`; the backer takes back the min-ADA |

Rolling shares from round r to r+1 when claiming is what stops double claims:
a token can claim round r exactly once, because claiming turns it into a
round-(r+1) token. A holder who missed rounds claims them in order.

## 6. Invariants

1. Money only leaves a raise through Withdraw (to the business, after a full
   raise, minus the fee) or Refund (to whoever burns shares, exactly
   `share_price` per share).
2. A raise never holds more than `goal` from backers.
3. Shares in circulation for round 0 always equal `raised / share_price` while
   the raise is `Open` or `Cancelled`.
4. A payout pays at most `per_share` per round-r share, once per share.
5. Pausing stops new money coming in (Create, Back, Deposit). It never blocks
   Refund, Claim, Withdraw, Cancel or agreements: nobody's money can be trapped
   by a pause.
6. The business can never take backers' money before a raise is full, and can
   never stop a refund once a raise has failed or been cancelled.

## 7. Confidential documents

Off chain, the business encrypts its financial documents in the browser with a
random key `K` (XChaCha20-Poly1305) and uploads only the encrypted bundle, which
also carries `K` sealed to the business's own key. `docs_hash` is the SHA-256 of
that bundle, so nobody can swap the documents later. The public offering terms
are stored the same way and pinned by `terms_hash`.

Each wallet derives an X25519 key pair from a CIP-30 signature over a fixed
message. Ed25519 signatures are deterministic, so the same wallet always gets
the same key, and nothing has to be stored. A backer's public key goes in their
Agreement; on Approve, the business seals `K` to it (an ephemeral X25519
exchange, then XChaCha20-Poly1305: 104 bytes for a 32-byte key, inside the
validator's 256-byte limit). Only that backer can open it.

Min-ADA: the raise and agreement datums grow (`raised`, `rounds`, the sealed
key) while their lovelace is fixed by the validator, so the off-chain code locks
3 ADA in each when it is created, enough for the largest datum. The raise keeps
its deposit for as long as it exists (it carries the payout rounds); the backer
takes the agreement's deposit back on CloseAgreement.

Known limit: once a backer has `K`, revoking the agreement on chain cannot take
the knowledge back. The confidentiality agreement they signed is the legal
remedy; the chain is the proof of who signed what, and when.

## 8. Known limits (hackathon scope)

- One UTxO per raise means backers of the same raise queue for it; fine at this
  scale, batching is future work.
- Payouts are in ADA. Stablecoin payouts are future work.
- Dust left in a payout UTxO after every share has claimed stays there.
- A full raise the business never withdraws stays locked; a withdrawal window
  with automatic refunds after it is future work.
