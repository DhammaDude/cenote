# Cenote protocol specification

Cenote is community investment crowdfunding on Cardano. A business raises ADA
from many backers. Each backing waits in its own UTxO until the raise either
reaches its minimum target before its deadline (then every backing settles into
share tokens for the backer and money for the business) or fails (then every
backing is refunded in full). The business then pays backers back under the
deal its terms set: a revenue share (with or without a cap) or a loan (equal
instalments, interest only with the principal at the end, or one payment at the
end). Each payment is a deposit that every share token claims its slice of,
enforced by the contract, and the contract never lets deposits go past the
total the raise owes per share. Before backing, a backer can sign the business's
confidentiality terms on chain and, once the business approves, read its
financial documents, which stay encrypted for everyone else.

Everything lives on chain. The app is a window onto the contract; if it went
away, every raise, refund and claim would still work.

## 1. Actors

| Actor | Who | Can |
|---|---|---|
| Business | the key hash in a raise's datum | create a raise, cancel it while it is open, deposit payouts, approve backers' document access |
| Backer | anyone | back an open raise, take a backing back until the raise is locked, claim payouts, sign a raise's terms, close their own agreement |
| Anyone (normally the relayer) | any wallet | lock a raise whose backings reach its minimum, settle a locked raise's backings, refund a cancelled or failed raise's backings |
| Protocol | the Settings owner and the fee address (validator parameters) | pause new money coming in; receive the protocol fee on each settled backing |

The relayer (`off-chain/src/relayer.ts`) is a convenience, not a trusted party:
every action it takes is one the validator allows anyone to take, and checks in
full. If it stopped, anyone could do the same from the app or the CLI.

## 2. One script

All logic is one Aiken multi-validator, `cenote`, with a `mint` and a `spend`
handler. Its hash is both the policy id of every Cenote token and the payment
credential of the Cenote address. Every Cenote UTxO sits at exactly
`Address { payment: Script(cenote), stake: None }`.

Parameters (fixed per deployment):

- `settings_policy`, `settings_token_name`: the contracts-library Settings
  instance whose `pause_protocol` flag gates new money.
- `fee_bps`: protocol fee in basis points (at most 1000; 300 on the preprod
  deployment), taken from each settled backing, paid by the business.
- `fee_address`: where the fee goes.
- `min_duration`, `max_duration`: how far from creation a raise's deadline may
  be (7 and 90 days on public networks; the devnet tests use shorter).

Constants: the relay fee is 0.25% of a settlement, at least 1 ADA (Hearth's
rule), paid from the business's side; a backing carries a 2 ADA deposit on top
of what it backs, returned with the shares or the refund.

## 3. Identity and tokens

A raise's id is `blake2b_224(cbor(seed))`, where `seed` is an output reference
the creation transaction spends. Spending a UTxO can only happen once, so ids
are unique.

All asset names are one tag byte, then the 28-byte id, then for some a 2-byte
big-endian round number:

| Token | Name | Quantity | Lives in |
|---|---|---|---|
| Raise state | `"S" ++ id` | 1, ever | the raise UTxO |
| Backing | `"B" ++ id` | 1 per backing | a backing UTxO, until settled or refunded |
| Share, round r | `"H" ++ id ++ r` | one per share | backers' wallets |
| Payout, round r | `"P" ++ id ++ r` | 1 per round | the round-r payout UTxO |
| Agreement | `"A" ++ id` | 1 per agreement | an agreement UTxO |

A Cenote UTxO is genuine only if it holds the matching state, backing, payout
or agreement token. Tokens of this policy can only be minted in the
transactions below, so a UTxO someone sends to the address by hand, without the
token, is ignored by the app and cannot satisfy any check (a look-alike backing
cannot count towards a lock, for example).

## 4. Datums

```
Raise {
  id, business: VerificationKeyHash,
  business_address: Address,  -- a key address; settled money goes here
  goal: Int,            -- lovelace; also the cap
  min_target: Int,      -- lovelace; 0 < min_target <= goal, whole shares (default 75% of goal)
  share_price: Int,     -- lovelace per share; goal % share_price == 0
  deadline: POSIXTime,
  terms_hash: ByteArray,   -- 32 bytes: offering terms + confidentiality agreement
  docs_hash: ByteArray,    -- 32 bytes: the encrypted financial document bundle
  raised: Int,          -- lovelace settled so far (shares issued x share_price)
  status: Open | Funded | Cancelled,   -- Funded means locked: it succeeded
  rounds: Int,          -- payout rounds deposited so far
  owed_per_share: Int,  -- lovelace owed per share in total; 0 = no total (uncapped revenue share)
  paid_per_share: Int,  -- lovelace deposited per share so far, over all rounds
}

Backing { id, backer: Address, shares: Int }   -- backer: a key address

Payout { id, round: Int, per_share: Int }

Agreement {
  id, backer: VerificationKeyHash,
  backer_key: ByteArray,     -- 32-byte X25519 public key for sealed boxes
  terms_hash: ByteArray,     -- must equal the raise's terms_hash when signed
  sealed_key: Option<ByteArray>,  -- the document key, sealed to backer_key
}
```

## 5. Transactions

Every action checks that the full set of Cenote tokens minted or burned equals
exactly what it expects (no extra minting can ride along), and that every Cenote
output goes back to the one address with an inline datum, no reference script,
and exactly the expected tokens. Single-UTxO actions also require that exactly
one input comes from the Cenote script, which blocks double satisfaction.
Settle and Refund spend the raise and a batch of its backings together; there
the raise's handler checks every backing at once, outputs are matched to
backings by position (so one output can never pay two backings), and the raise
and those backings must be the only Cenote inputs.

| Action | Who signs | When | Effect |
|---|---|---|---|
| Create | business | not paused; deadline `min_duration` to `max_duration` away; `owed_per_share` is 0 or at least `share_price` | spend `seed`, mint `S++id`, lock the Raise with `raised = 0`, `Open`, `rounds = 0`, `paid_per_share = 0` |
| Back | anyone | not paused; raise `Open` (reference input); before the deadline | mint `B++id`; a new backing UTxO holding at least `shares * share_price + 2 ADA`; `0 < shares * share_price <= goal` |
| CancelBacking | that backer's payment key | raise still `Open` | burn `B++id`; the backer takes the whole backing back |
| Lock | anyone | `Open`; before the deadline | reference genuine backings of this raise adding up to at least `min_target`; status `Funded`; value unchanged |
| Cancel | business | `Open` | status `Cancelled`; nothing else changes |
| Settle | anyone | `Funded` | for each backing in the batch: `shares` round-`rounds` shares plus its deposit to the backer; mint those shares, burn the backing tokens; `raised += total`; at least `total - 3% - relay fee` to `business_address`, the 3% to `fee_address` |
| Refund | anyone | `Cancelled`, or `Open` and the whole validity range after the deadline | each backing in the batch goes back, in full, to its backer; burn the backing tokens; the raise is unchanged |
| Deposit(p) | business | not paused; `Funded`; some shares issued; `owed_per_share = 0` or `paid_per_share + p <= owed_per_share` | `rounds += 1`; `paid_per_share += p`; mint `P++id++r` for `r = old rounds`; create a payout UTxO holding at least `p * raised / share_price` lovelace |
| Claim(n) | anyone | always | burn `n` round-r shares, mint `n` round-(r+1) shares, remove exactly `n * p` from the payout UTxO |
| Sign | backer | raise not `Cancelled` | mint `A++id`, create an Agreement whose `terms_hash` equals the raise's (read as a reference input) |
| Approve(k) | business of that raise | always | set `sealed_key = Some(k)` on one agreement; nothing else changes |
| CloseAgreement | that backer | always | burn `A++id`; the backer takes back the min-ADA |

Rolling shares from round r to r+1 when claiming is what stops double claims:
a token can claim round r exactly once, because claiming turns it into a
round-(r+1) token. A holder who missed rounds claims them in order. A backing
settled after payouts began receives shares of the current round, so it never
claims a round deposited before it was settled.

The relayer's rules (off-chain policy, not enforced on chain): lock as soon as
backings reach the goal, or reach the minimum within an hour of the deadline;
settle locked raises in batches of 8; refund cancelled raises at once and
missed raises 24 hours after the deadline. Backings that land in the same
block as the lock can take a raise slightly past its goal; they are settled
like any other.

## 6. Invariants

1. A backing's money leaves it only to its backer (CancelBacking or Refund, in
   full) or, once its raise is locked, split between the backer's shares, the
   business and the fees (Settle).
2. A raise is locked only if genuine backings of it adding up to its minimum
   existed before its deadline. Once locked, no backing can be taken back or
   refunded, and no new backing can be made.
3. Shares in circulation always equal `raised / share_price` across rounds.
4. A payout pays at most `per_share` per round-r share, once per share.
5. Pausing stops new money coming in (Create, Back, Deposit). It never blocks
   Lock, CancelBacking, Refund, Settle, Claim, Cancel or agreements: nobody's money
   can be trapped by a pause.
6. The business can never take backers' money before a raise succeeds, and can
   never stop a refund once a raise has failed or been cancelled.
7. `paid_per_share` is the sum of every round's `per_share` and never exceeds
   `owed_per_share` when one is set; a raise with `paid_per_share =
   owed_per_share > 0` is repaid and takes no further deposits.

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

- Deal terms (rate, term, schedule, revenue percentage) live in the terms
  document, pinned on chain by `terms_hash`. The contract enforces the total
  owed per share, not the schedule: it cannot make a business pay, or pay on
  time. The app counts the schedule from the deadline and shows a raise as on
  schedule, behind or repaid from the deposits it sees, and flags a raise whose
  `owed_per_share` does not match its terms. Late fees, default handling and
  collateral are future work; revenue figures are reported by the business.

- Payouts are in ADA. Stablecoin payouts are future work.
- Dust left in a payout UTxO after every share has claimed stays there.
- The goal caps each backing and the relayer locks at the goal, but backings
  made in the same block as the lock can overshoot it slightly.
- A cancelled or missed raise's own UTxO (its 3 ADA deposit) stays at the
  address after its backings are refunded; closing it is future work.
- The settle relay fee has a 1 ADA floor, so settling very small backings one
  at a time costs the business proportionally more; the relayer batches them.
- A deposit made while some backings of a locked raise are still unsettled
  would skip those shares (they settle into the next round) yet still count
  toward `paid_per_share`. The contract cannot see unsettled backings, so the
  off-chain library and the app refuse a deposit until every backing has
  settled. A business building its own transactions could still do it.
- The hosted document store and chain relay rate limit per wallet and per
  visitor, but per server instance only, and a new wallet costs nothing; a
  determined uploader can still fill storage. Stored files are never run as
  pages (served as attachments under a sandboxing policy).
- A backer's document key is derived from a wallet signature and cached in the
  browser's local storage, so a script injected into the page could read it.
  The hosted site sends a strict Content-Security-Policy to prevent that.
