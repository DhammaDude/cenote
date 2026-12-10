# Changelog

What changed in Cenote, in plain words, newest first. Each entry matches one or more
commits; `git log` has the detail. Network: Cardano preprod testnet only.

## 2026-12-10 (internal review)

An internal review of the contract, off-chain library, relayer, hosted functions
and app, with automated tests for every fix. An independent audit is planned.

### Fixed
- A terms file whose name or summary was not text could crash the raise list for
  every visitor. Terms are now fully checked (shape, types, lengths) before they
  are shown; deals with an unknown type, repayment or frequency are refused.
- A payout deposited while backings were still settling skipped those late shares
  but still counted toward what each share is owed. The library and the app now
  refuse a deposit until every backing has settled (see spec, known limits).
- Clearer errors for deposits on raises that are not funded or have no shares yet.
- Create form limits now match what the app accepts; duplicate list keys fixed;
  decrypted documents are saved under a sanitised file name.

### Security
- The hosted chain relay forwards only the provider reads the app needs (deny by
  default) and rate limits each visitor, so it cannot be used as an open gateway.
- Files read back from the document store are served as attachments under a
  sandboxing policy, so an uploaded file can never run as a page on the site.
- The site sends a strict Content-Security-Policy, HSTS, a Permissions-Policy and
  a same-origin opener policy.
- Showcase pictures that are too large, or declare huge dimensions, are not shown.

## 2026-12-10

### Added
- **Business showcase on every raise.** A business can add a logo, a cover photo, up to
  three gallery pictures, an "About" text, its location and links to its website and
  social accounts. Raise cards and raise pages show them. The showcase sits inside the
  public terms, so the terms hash on chain fixes it: pictures and links cannot be
  swapped after backers have seen them.
- **Hosted site** at https://cenote-app.netlify.app (preprod). A small server relay
  reads the chain so the provider key never reaches the browser.
- **Deal types.** Revenue share (with or without a cap) and three loan schedules:
  equal instalments, interest only, or one payment at the end. The total owed per
  share and what has been paid are recorded on chain; the contract refuses payments
  past the total, and the raise page shows whether a business is on schedule,
  behind, or repaid.
- **Per-backing raises.** Each backing is its own output that can be locked,
  settled or refunded on its own, with a relayer that moves raises along.
- **Real-browser end-to-end test** (16 steps, two throwaway wallets on a local devnet),
  alongside the contract tests and the devnet integration test.
- Submission package: form answers, requirements checklist and demo script.

### Fixed
- Raise pages fit a phone screen (long ids wrap, title and badge share the row).
- Free-tier provider rate limits no longer empty the page: identical reads are shared
  and paced.
- The hosted document store now works on the host's older server runtime.
- Test raises with no published terms are left out of the list unless backings still
  wait on them.

### Security
- Pictures are resized in the browser before upload, which drops hidden data such as
  a photo's location. Every picture, document and terms file is checked against its
  hash when it is read back, so the store can withhold a file but never swap one.
- Social links must be `https` and must point to the site they are labelled as.
- Financial documents are encrypted in the browser and shared only with backers the
  business approves. Internal review with automated tests; an independent audit is
  planned.

### Earlier
- Protocol spec and validators with attack tests, off-chain library and CLI, the web
  app, and the first preprod deployment. Pieces reused from Hearth and Pulsewave are
  labelled where they live (see README).
