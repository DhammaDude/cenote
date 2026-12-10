# Cenote demo script

For a screen recording (about 4 minutes) or the live pitch call. Run on preprod with a test wallet; never a real wallet.

## Before recording

- [ ] `just app` is running and http://127.0.0.1:5173 loads.
- [ ] The relayer is running: `just -f off-chain/Justfile relayer`.
- [ ] The test wallet is on preprod and has test ADA.
- [ ] A second test wallet is ready for the business side, or use one of the demo raises.
- [ ] Browser zoom at 100%, notifications off, other tabs closed.

## 1. The problem (30 seconds)

Small businesses raising from their own customers pay platforms like Wefunder about 7.9%, wait on a middleman to hold the money, and give backers little control. Cenote does the same job on Cardano: the contract holds every backing and only releases it under the raise rules.

## 2. Home page (20 seconds)

Show both halves: "Raise money for your business" and "Back a business you believe in". Scroll to the list of raises.

## 3. A raise from the backer's side (60 seconds)

- Open a demo raise. Point out the goal, the minimum target marker on the progress bar, the share price and the deadline.
- Show the deal types: Ridgeline is an instalment loan (open its payment schedule), Harbourline interest only, Northfield a revenue share capped at 1.5 times, Nodewell an uncapped revenue share. The total owed per share is on chain, and deposits can never go past it.
- Connect the test wallet. Back one share. Show the transaction confirm.
- Take the backing back to show a backer can leave any time before the lock. Back again.

## 4. Lock and settle (45 seconds)

- Explain: when the goal is backed, or the minimum is reached near the deadline, the raise locks. The relayer does it on its own; anyone can press the button in "Move it along".
- Settle: each backer gets share tokens, the business gets the ADA less the 3% fee and the 0.25% relay fee. If a raise fails, everyone gets a full refund, free.

## 5. Revenue back to backers (45 seconds)

- From the business side, deposit revenue.
- From the backer side, claim the share of that deposit.

## 6. Under the hood (30 seconds)

- One Aiken validator with 108 checks, including attack tests.
- Each backing sits in its own UTxO, so many people can back at once.
- `just build` and `just test` run everything, including a devnet end-to-end test and a real-browser test.
- Deployed on preprod; addresses and policy IDs are in the README.

## 7. Close (15 seconds)

3% fee, only on success, paid by the business. Internal review with automated tests; independent audit planned before mainnet.
