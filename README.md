# Cenote

Investment crowdfunding on Cardano, for businesses raising money and for the people backing them. A business raises money by selling shares; backers receive share tokens; the business pays them back under the deal it chose (a revenue share or a loan), and share holders claim each payment. The business's real financial documents stay confidential: they are encrypted in the business's browser and shared only with backers who sign the offering terms with their wallet and whom the business approves.

Non-custodial throughout. Funds sit in one Aiken validator, never with an operator. Nobody, including the protocol owner, can move a backer's money except by the rules below.

Built for the Cardano DevX Hackathon 2026. Scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init); uses IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) Settings for the protocol pause.

## How it works

1. **Create.** A business opens a raise: a goal (also the cap), a minimum it can work with (75% of the goal unless it sets another), a share price, a deadline 7 to 90 days away (30 by default), public terms and the hash of its encrypted documents.
2. **Back.** Backers buy whole shares before the deadline. Each backing waits in its own UTxO in the contract, so any number of people can back at once. Until the raise is locked, a backer can take their backing back.
3. **Documents.** A backer signs the terms on chain (an agreement UTxO holding their wallet-derived X25519 public key). The business approves by sealing the document key to that key. Only that backer can then decrypt the documents.
4. **Lock, then settle.** Once backings reach the goal, or reach the minimum near the deadline, the raise is locked: no more backings, no taking back. Each backing then settles: the backer gets their share tokens, the business gets the money less a 3% protocol fee and a 0.25% relay fee (at least 1 ADA). These are the rules of our earlier crowdfunding app, Hearth, adapted for an investment raise.
5. **Or refund.** If the minimum is not reached by the deadline, or the business cancels, every backing goes back to its backer in full. No fee.
6. **Pay backers back.** The business picks a deal when it creates the raise: a revenue share, with or without a cap, or a loan repaid in equal instalments, as interest only with the principal at the end, or in one payment at the end. The terms carry the rate, term and schedule; the contract records the total each share is owed and refuses any deposit that would go past it. Each payment is a deposit of ADA per share; each holder claims once per round, and claiming moves their shares to the next round, so a claim can never repeat. The app shows each raise as on schedule, behind or repaid. The contract cannot make a business pay; the schedule is the business's promise, and the page shows whether deposits keep up with it.

**Relayer.** Locking, settling and refunding are open to anyone; the relayer (`just -f off-chain/Justfile relayer`) does them on its own, polling every 30 seconds. It holds no one's money, only a wallet that pays transaction fees, and every step it takes is checked in full by the contract. It refunds a missed raise 24 hours after the deadline; anyone can do it sooner from the app.

**Pause.** The protocol owner can pause new money (create, back, deposit) through the Settings instance. A pause never blocks refunds, settlement, claims, cancels or agreements, so funds can always leave.

The full protocol, invariants and known limits are in [`spec/cenote.md`](spec/cenote.md).

## Repository

```
cenote/
├── on-chain/     Aiken validator (validators/cenote.ak) and 108 checks, attacks included
├── off-chain/    TypeScript library (MeshJS) for every action, CLI, relayer, devnet end-to-end test
├── app/          Web app (Vite + React), any CIP-30 wallet; e2e/ drives it in a real browser
├── devnet/       Yaci DevKit local chain
├── spec/         Protocol specification
└── blueprint/    CIP-57 blueprint (built)
```

## Build and test

Needs `just`, Aiken v1.1.x, Node 22 and Yaci DevKit (see `AGENTS.md`).

```bash
just build    # validators, off-chain library, web app
just test     # Aiken tests, off-chain tests, app tests, then the devnet end-to-end tests
```

The devnet tests run against a real local chain. The integration test covers every action (create, sign terms, approve, back, take back, lock below the minimum refused, lock, backing after the lock refused, settle with the exact amounts to the business and the fee address, deposit, claim, double claim refused, cancel, a relayer pass refunding, early refund refused, pause, refund after the deadline) and checks that the ledger refuses the unauthorized attempts. The browser test (`app/e2e`) then drives the web app in headless Chromium as a business and a backer, each with a throwaway devnet wallet, through 14 steps from creating a raise to claiming a payout.

## Run the app on preprod

```bash
cp app/.env.example app/.env.local    # set VITE_DEMETER_API_KEY (a Demeter preprod key)
just app                              # http://127.0.0.1:5173
```

Connect a CIP-30 wallet (Lace, Eternl and others) set to preprod. The app reads the deployment from `off-chain/cenote.json`. Encrypted documents and public terms go to a small content-addressed store that runs inside the app's server (`app/server/blob-store.ts`). It only ever holds ciphertext and public terms, accepts an upload only with a fresh wallet signature over the file's fingerprint (one signature per batch), and every read is checked against its on-chain hash.

To try it on a local devnet instead, start `just -f devnet/Justfile dev`, deploy with `just -f off-chain/Justfile deploy`, and set `VITE_INDEXER_URL=/yaci/api/v1/`. The app then offers two throwaway test wallets, so no real wallet is involved.

## Hosted site (optional)

Live on preprod at https://cenote-app.netlify.app. The same app can run as a public site on Netlify (`netlify.toml`). Two small functions stand in for the local server: `netlify/functions/chain.mts` relays chain requests to Demeter and adds the provider key on the server, so the key never reaches a browser; `netlify/functions/blobs.mts` is the blob store on Netlify Blobs, with the same signed-upload check as the local one. The app is built locally, because it bundles the compiled validator:

```bash
npm --prefix netlify install
sh app/scripts/build-hosted.sh          # fails if the provider key turns up in the build
npx netlify-cli deploy --prod --dir app/dist --functions netlify/functions
```

Set `DEMETER_API_KEY` and `CARDANO_NETWORK=preprod` in the Netlify site's environment variables. The relay refuses mainnet.

## Preprod deployment

Deployed on preprod on 2026-12-10 (`off-chain/cenote.json`, `off-chain/settings.json`).

| | |
|---|---|
| Cenote script address | `addr_test1wrnkp6c50efzam32kk77r2ps9ujsnwn3dqh52vmrm7w66gqc739tu` |
| Cenote policy id (raise, backing, share, payout and agreement tokens) | `e760eb147e522eee2ab5bde1a8302f2509ba71682f453363df9dad20` |
| Deploy transaction | `4851a3b3a176b5f4d8b22ce10fbd3682a5434b60619eda97ad1760bf42835742` |
| Protocol fee | 300 bps (3%), on settled backings |
| Deadlines | 7 to 90 days |

A smoke-test raise, set up as a 10% single-payment loan (11 ADA owed per 10 ADA share), ran its full lifecycle on preprod: create, back, take back, back again, a relayer pass locking it, a relayer pass settling it, a 1 ADA deposit and its claim, a 10 ADA deposit that repaid it in full, and a further deposit refused. Raise id `522d9635c7b645143b2f5af724893651754a226ba1b44952f550af11`. The open raises on the page are fictional demos.

To deploy your own instance, use a funded preprod wallet (`MNEMONIC` and `DEMETER_API_KEY` in `off-chain/.env.local`, `CARDANO_NETWORK=preprod` in `.env`):

```bash
just -f off-chain/Justfile deploy     # launches Settings; writes off-chain/cenote.json
```

## Security notes

- One canonical script address with no staking part. Single-UTxO actions check that exactly one Cenote input is spent; batch settlement and refund match each backing to its own output by position and allow no other Cenote inputs, so one output can never satisfy two checks.
- Every action checks the exact tokens minted and the exact value and datum of each continuing output, and requires inline datums with no reference scripts.
- A raise's identity comes from a spent seed UTxO, so it can't be faked or duplicated; queries only trust UTxOs that hold their genuine token.
- Documents are encrypted with XChaCha20-Poly1305 under a random key. Key sealing uses X25519, with keys derived from a deterministic wallet signature, so nothing secret is stored.
- This is hackathon code with an internal review and automated tests, not an independent audit. contracts-library is pre-release.

## Team

Wes Clarke, Anarchologic Labs.

The validators, off-chain library and CLI were written for this hackathon. Some app pieces are ported from earlier Anarchologic Labs apps, and each ported file says so at its top:

- From Hearth (Cardano crowdfunding): the rules for minimum targets, locking, the relay fee and auto-refunds, and the relayer's pattern (`off-chain/src/relayer.ts`, `relayer-main.ts`, rewritten for Cenote; no Hearth code copied); the design system (`app/src/hearth.css`), toast notices (`app/src/toast.tsx`), wallet helpers (`app/src/wallet.ts`), and the signed-upload check with its tests (`app/server/uploadAuth.ts`, `app/server/uploadAuth.test.mjs`, `app/src/uploadMessage.ts`).
- From Pulsewave (wallet-based chat): handling of wallets that return `signData` as a plain string, and caching the derived document key per address (`app/src/crypto.ts`).
