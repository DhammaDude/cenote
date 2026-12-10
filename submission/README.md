# Cenote: hackathon submission package

Cardano DevX Hackathon 2026. Everything the judges need, in one place.

## Final form (due 2026-12-13 18:00 UTC)

| Field | Answer |
|---|---|
| Team | Cenote |
| Repository | https://github.com/DhammaDude/cenote |
| Final commit SHA | to be filled in at submission (the head of `main` once pushed) |
| Hosted URL (optional) | https://cenote-app.netlify.app (preprod) |

## Pitch (due 2026-12-15 18:00 UTC)

- Pitch PDF: [`../pitch/cenote-pitch.pdf`](../pitch/cenote-pitch.pdf) (source: `../pitch/pitch.html`), included in the final commit.
- Demo script and talk outline: [`demo-script.md`](demo-script.md).

## Requirements checklist

| Requirement | Where it is met |
|---|---|
| Public repo, created after kickoff, first commit by cardano-init | Commit 01af726, "chore: scaffold project with cardano-init" |
| Uses cardano-init and contracts-library | Scaffold above; Settings from contracts-library parameterise the validator |
| `just build` and `just test` pass, including the devnet end-to-end tests | Root `Justfile`; README "Build and test" |
| Own validator tests | `on-chain/validators/cenote.test.ak` (108 checks, attacks included) |
| Validators on preprod, addresses and policy IDs in the README | README "Preprod deployment" |
| Frontend runs on preprod with one command, `.env.example`, provider key | `app/.env.example`, `just app` |
| README lists team members and gives an overview | README "Team" and opening sections |
| Pre-existing work identified | Code ported from earlier projects is labelled where it appears |
| Pitch shows profitability | Pitch slides on the business model |

## What to show in two minutes

1. The home page: one half for businesses raising, one half for backers.
2. A demo raise on preprod: progress bar with the minimum-target marker.
3. Back it with a test wallet, take the backing back, back again.
4. The relayer locks and settles; the backer receives share tokens.
5. The business deposits revenue; the backer claims a share.
