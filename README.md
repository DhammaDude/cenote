# Cenote

Investment crowdfunding on Cardano. A business raises money by selling shares; backers receive share tokens; the business later deposits revenue payouts that share holders claim. The business's real financial documents stay confidential: they are encrypted in the business's browser and shared only with backers who sign the offering terms with their wallet and whom the business approves.

Non-custodial throughout. Funds sit in one Aiken validator, never with an operator. Nobody, including the protocol owner, can move a backer's money except by the rules below.

Built for the Cardano DevX Hackathon 2026. Scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init); uses IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) Settings for the protocol pause.

## How it works

1. **Create.** A business opens a raise: goal, share price, deadline, public terms and the hash of its encrypted documents. A state token marks the raise's one UTxO.
2. **Back.** Backers buy whole shares before the deadline; their ADA goes into the raise UTxO and they receive share tokens. The raise can never be oversold.
3. **Documents.** A backer signs the terms on chain (an agreement UTxO holding their wallet-derived X25519 public key). The business approves by sealing the document key to that key. Only that backer can then decrypt the documents.
4. **Withdraw or refund.** When the goal is met, the business withdraws the raise, minus a protocol fee (1% by default, capped at 10% on chain). If the deadline passes short of the goal, or the business cancels, every backer refunds in full.
5. **Payouts.** The business deposits ADA per share. Each holder claims once per payout round; claiming moves their shares to the next round, so a claim can never repeat.

**Pause.** The protocol owner can pause new money (create, back, deposit) through the Settings instance. A pause never blocks refunds, claims, withdrawals, cancels or agreements, so funds can always leave.

The full protocol, invariants and known limits are in [`spec/cenote.md`](spec/cenote.md).

## Repository

```
cenote/
├── on-chain/     Aiken validator (validators/cenote.ak) and 73 unit tests, attacks included
├── off-chain/    TypeScript library (MeshJS) for every action, CLI, devnet end-to-end test
├── app/          Web app (Vite + React), any CIP-30 wallet
├── devnet/       Yaci DevKit local chain
├── spec/         Protocol specification
└── blueprint/    CIP-57 blueprint (built)
```

## Build and test

Needs `just`, Aiken v1.1.x, Node 22 and Yaci DevKit (see `AGENTS.md`).

```bash
just build    # validators, off-chain library, web app
just test     # Aiken tests, off-chain tests, app tests, then the devnet end-to-end test
```

The devnet test runs the whole lifecycle against a real local chain (create, sign terms, approve, back, over-cap refused, withdraw, deposit, claim, double-claim refused, cancel, refund, pause) and checks that the ledger refuses the unauthorized attempts.

## Run the app on preprod

```bash
cp app/.env.example app/.env.local    # set VITE_DEMETER_API_KEY (a Demeter preprod key)
just app                              # http://127.0.0.1:5173
```

Connect a CIP-30 wallet (Lace, Eternl and others) set to preprod. The app reads the deployment from `off-chain/cenote.json`. Encrypted documents and public terms go to a small content-addressed store that runs inside the app's server (`app/server/blob-store.ts`). It only ever holds ciphertext and public terms, accepts an upload only with a fresh wallet signature over the file's fingerprint (one signature per batch), and every read is checked against its on-chain hash.

To try it on a local devnet instead, start `just -f devnet/Justfile dev`, deploy with `just -f off-chain/Justfile deploy`, and set `VITE_INDEXER_URL=/yaci/api/v1/`. The app then offers two throwaway test wallets, so no real wallet is involved.

## Preprod deployment

Deployed on preprod on 2026-12-10 (`off-chain/cenote.json`, `off-chain/settings.json`).

| | |
|---|---|
| Cenote script address | `addr_test1wpfpeh4u325dut8gnlv79atf2tp08drn2xux8xsfn6hverstsd9jv` |
| Cenote policy id (raise, share, payout and agreement tokens) | `521cdebc8aa8de2ce89fd9e2f56952c2f3b47351b8639a099eaecc8e` |
| Settings policy id (contracts-library) | `34cd0857e0ca4acfd4c236c708a2a9d4ac05aa55a34db9e67b6843b3` |
| Settings address | `addr_test1wq6v6zzhur9y4n75cgmvwz9z4822cpd22k35mw0x0d5y8vcvx6ent` |
| Deploy transaction | `46a46e693703d4d8001c6a17dd1d64c04526c12161e583b56bf7ab7a6d8a93f0` |
| Protocol fee | 100 bps (1%) |

A smoke-test raise ran its full lifecycle on preprod (create, back, withdraw, deposit, claim); raise id `060cc048b054efd1c718764413ae1c92521b9990a0ebbfdcf2922786`.

To deploy your own instance, use a funded preprod wallet (`MNEMONIC` and `DEMETER_API_KEY` in `off-chain/.env.local`, `CARDANO_NETWORK=preprod` in `.env`):

```bash
just -f off-chain/Justfile deploy     # launches Settings; writes off-chain/cenote.json
```

## Security notes

- One canonical script address with no staking part; every spend checks that exactly one Cenote input is spent, so two raises can't be satisfied by one output.
- Every action checks the exact tokens minted and the exact value and datum of each continuing output, and requires inline datums with no reference scripts.
- A raise's identity comes from a spent seed UTxO, so it can't be faked or duplicated; queries only trust UTxOs that hold their genuine token.
- Documents are encrypted with XChaCha20-Poly1305 under a random key. Key sealing uses X25519, with keys derived from a deterministic wallet signature, so nothing secret is stored.
- This is hackathon code with an internal review and automated tests, not an independent audit. contracts-library is pre-release.

## Team

Wes Clarke, Anarchologic Labs.

The validators, off-chain library and CLI were written for this hackathon. Some app pieces are ported from earlier Anarchologic Labs apps, and each ported file says so at its top:

- From Hearth (Cardano crowdfunding): the design system (`app/src/hearth.css`), toast notices (`app/src/toast.tsx`), wallet helpers (`app/src/wallet.ts`), and the signed-upload check with its tests (`app/server/uploadAuth.ts`, `app/server/uploadAuth.test.mjs`, `app/src/uploadMessage.ts`).
- From Pulsewave (wallet-based chat): handling of wallets that return `signData` as a plain string, and caching the derived document key per address (`app/src/crypto.ts`).
