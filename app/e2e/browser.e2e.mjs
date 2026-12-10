// Real-browser end-to-end test: headless Chromium drives the Cenote app on a
// local devnet, as a business and as a backer, each in its own browser profile
// with its own throwaway devnet wallet (src/devWallet.ts, funded by the faucet).
// No real wallet, no real key, no network beyond localhost.
//
// The approach (a fresh headless profile per party, the standard wallet shape,
// a pass/fail count with a real exit code) is ported from Pulsewave's
// scripts/browser-*.mjs and XylemChain's scripts/browser-anchor-check.mjs.
//
// Flow: business creates a raise with terms and an encrypted document; backer
// reads the terms, signs them, backs a share and takes it back, then backs every
// share; business approves the request; the raise is locked and its backing
// settled (the relayer's steps, here done from the page); business deposits a
// payout; backer decrypts the document and claims, and cannot claim twice.
// Run through app/e2e/run.sh (which deploys and serves the app first).
import { chromium } from "playwright";

const APP = process.env.APP_URL ?? "http://127.0.0.1:5174";
const TX_MS = 360_000; // the app itself gives a transaction up to 6 minutes
const NAME = `E2E Bakery ${Date.now().toString(36)}`;
const SECRET = `E2E FINANCIALS ${Math.random().toString(36).slice(2)}`;
const EXPECTED_STEPS = 15;

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) {
    pass++;
    console.log("  ok   ", name);
  } else {
    fail++;
    console.log("  FAIL ", name, extra);
  }
};

async function waitForApp() {
  for (let i = 0; i < 90; i++) {
    try {
      if ((await fetch(APP)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`app not serving at ${APP}`);
}

/** A party: its own browser profile, connected with its own devnet wallet. */
async function party(browser, label, slot) {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`  [${label} page error]`, String(e)));
  await page.goto(APP);
  const select = page.locator(".wallet-nav select");
  await select.locator("option", { hasText: `Devnet test wallet ${slot}` }).waitFor({ state: "attached", timeout: 60_000 });
  await select.selectOption({ label: `Devnet test wallet ${slot}` });
  await page.getByRole("button", { name: "Connect" }).click();
  await page.locator(".wallet-connected").waitFor({ timeout: 120_000 });
  return page;
}

/** Click a button that runs a transaction and wait for its confirmed (or error) toast. */
async function tx(page, buttonName, label) {
  // Toast text is "<label>: confirmed"; some labels carry a suffix ("Approve 1a2b3c...").
  const confirmedText = new RegExp(`${label}[^:]*: confirmed`);
  const errorText = new RegExp(`${label}[^:]*:`);
  // A success toast lasts 7 s: let an earlier one for the same label clear first,
  // or it could vanish as the new one appears and the count never rise.
  const earlier = page.locator(".toast--success", { hasText: confirmedText });
  for (let i = 0; i < 20 && (await earlier.count()) > 0; i++) await page.waitForTimeout(500);
  const before = await earlier.count();
  await page.getByRole("button", { name: buttonName }).first().click();
  const deadline = Date.now() + TX_MS;
  while (Date.now() < deadline) {
    const failed = page.locator(".toast--error", { hasText: errorText });
    if (await failed.count()) throw new Error(await failed.first().innerText());
    if ((await page.locator(".toast--success", { hasText: confirmedText }).count()) > before) return;
    await page.waitForTimeout(1000);
  }
  throw new Error(`${label}: no confirmation within ${TX_MS / 1000}s`);
}

async function openRaise(page) {
  await page.locator(".brand-lockup").first().click();
  const card = page.locator(".raise-card", { hasText: NAME });
  await card.waitFor({ timeout: 120_000 });
  await card.click();
  await page.getByRole("heading", { name: NAME }).waitFor();
}

/** Reopen the raise until `locator` shows up (the indexer can lag a block). */
async function until(page, locator, what) {
  for (let i = 0; i < 25; i++) {
    if (await locator.first().isVisible().catch(() => false)) return;
    await page.waitForTimeout(4000);
    await openRaise(page);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    ok(`${name} (${Math.round((Date.now() - t) / 1000)}s)`, true);
  } catch (e) {
    ok(name, false, String(e).replace(/\s*\n\s*/g, " | "));
    throw e;
  }
}

await waitForApp();
const browser = await chromium.launch({ headless: true });
try {
  let biz;
  let backer;
  await step("both throwaway wallets connect", async () => {
    biz = await party(browser, "business", "A");
    backer = await party(browser, "backer", "B");
  });

  await step("business creates a loan raise (terms public, document encrypted)", async () => {
    await biz.getByRole("button", { name: "Start a raise" }).first().click();
    const field = (label) => biz.locator("label.form-group", { hasText: label }).locator("input, textarea").first();
    await field("Business name").fill(NAME);
    await field("One-line summary").fill("End-to-end test raise");
    await field("Goal (ADA)").fill("30");
    await field("Share price (ADA)").fill("10");
    await field("Open for (days").fill("1");
    await biz.locator("label.form-group", { hasText: "Deal type" }).locator("select").selectOption("single");
    await field("Interest rate").fill("10");
    await field("Term (months)").fill("12");
    // 10 ADA a share at 10% simple for a year: 11 ADA owed per share.
    await biz.getByText("is owed 11 ADA in total").waitFor({ timeout: 10_000 });
    await field("Offering terms").fill("Test terms: 5% of revenue, quarterly.");
    await biz
      .locator('input[type="file"]')
      .setInputFiles({ name: "financials.txt", mimeType: "text/plain", buffer: Buffer.from(SECRET) });
    await tx(biz, "Encrypt, upload and create the raise", "Create raise");
    await biz.getByRole("heading", { name: NAME }).waitFor({ timeout: 60_000 });
  });

  await step("backer reads the public terms from the store", async () => {
    await openRaise(backer);
    await backer.getByText("Offering terms and confidentiality").click();
    await backer.getByText("Test terms: 5% of revenue, quarterly.").waitFor({ timeout: 30_000 });
  });

  await step("backer signs the confidentiality terms", async () => {
    await tx(backer, "Sign terms and request documents", "Sign the terms");
  });

  await step("backer backs 1 share", async () => {
    await until(backer, backer.getByLabel("Shares"), "back form");
    await backer.getByLabel("Shares").fill("1");
    await tx(backer, "Back 10 ADA", "Back the raise");
  });

  await step("backer takes the backing back before the lock", async () => {
    const button = backer.getByRole("button", { name: /^Take back my 1 share/ });
    await until(backer, button, "take-back button");
    await tx(backer, /^Take back my 1 share/, "Take back my backing");
  });

  await step("backer backs all 3 shares", async () => {
    // Wait until the taken-back share is free again.
    await until(backer, backer.getByText("3 share(s) left"), "3 shares left");
    await backer.getByLabel("Shares").fill("3");
    await tx(backer, "Back 30 ADA", "Back the raise");
  });

  await step("business approves the document request", async () => {
    await until(biz, biz.getByRole("button", { name: "Approve and share key" }), "pending request");
    await tx(biz, "Approve and share key", "Approve");
  });

  await step("the fully backed raise is locked", async () => {
    const button = backer.getByRole("button", { name: /^Lock the raise now/ });
    await until(backer, button, "lock button");
    await tx(backer, /^Lock the raise now/, "Lock the raise");
  });

  await step("the backing settles: shares to the backer, money to the business", async () => {
    const button = biz.getByRole("button", { name: "Settle backings now" });
    await until(biz, button, "settle button");
    await tx(biz, "Settle backings now", "Settle backings");
  });

  await step("business deposits a payout of 1 ADA per share", async () => {
    await until(biz, biz.getByRole("button", { name: "Deposit payout" }), "deposit form");
    await biz.getByLabel("ADA per share").fill("1");
    await tx(biz, "Deposit payout", "Deposit payout");
  });

  await step("the raise records the payment against what it owes", async () => {
    await until(biz, biz.getByText("10 ADA per share left to pay"), "remaining owed");
    await openRaise(backer);
    await backer.getByText("Single-payment loan").first().waitFor({ timeout: 30_000 });
  });

  await step("backer decrypts the document and sees its exact contents", async () => {
    const button = backer.getByRole("button", { name: "Decrypt and download the documents" });
    await until(backer, button, "decrypt button");
    const [download] = await Promise.all([backer.waitForEvent("download", { timeout: 60_000 }), button.click()]);
    const chunks = [];
    for await (const c of await download.createReadStream()) chunks.push(c);
    const text = Buffer.concat(chunks).toString();
    if (text !== SECRET) throw new Error(`decrypted text differs: ${text.slice(0, 40)}`);
  });

  await step("backer claims 3 ADA from round 0", async () => {
    await until(backer, backer.getByRole("button", { name: "Claim 3 ADA (round 0)" }), "claim button");
    await tx(backer, "Claim 3 ADA (round 0)", "Claim round 0");
  });

  await step("the payout cannot be claimed twice", async () => {
    for (let i = 0; i < 10; i++) {
      await openRaise(backer);
      if (!(await backer.getByRole("button", { name: /^Claim .*\(round 0\)$/ }).isVisible())) return;
      await backer.waitForTimeout(4000);
    }
    throw new Error("claim button still shown after claiming");
  });
} catch {
  // the failing step is already counted and printed
} finally {
  await browser.close();
}
console.log(`browser e2e: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 && pass === EXPECTED_STEPS ? 0 : 1);
