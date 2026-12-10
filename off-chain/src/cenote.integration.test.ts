import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type CenoteContract,
  CenoteContract as Contract,
  hasBundledBlueprint,
  isRepaid,
  settlementFees,
} from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { relayOnce } from "./relayer.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End to end on a local Yaci devnet: every Cenote action, submitted for real,
// plus the attacks the ledger must reject. Runs only when a devnet is up
// (INDEXER_URL) and the blueprint is bundled; skips otherwise. The devnet
// component's `just test` starts an ephemeral devnet and runs this.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Cenote on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build on-chain first.");
    });
  });
}

const ADA = 1_000_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

async function freshWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10");
  await provider.addressTopup(address, "5000");
  await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
  return { wallet, address, words };
}

const sha = (byte: string) => byte.repeat(32);

(canRun ? describe : describe.skip)("Cenote on a Yaci devnet", () => {
  it("runs raises, backings, the relayer's actions, payouts and agreements", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const business = await freshWallet(provider);
    const backer = await freshWallet(provider);
    const backer2 = await freshWallet(provider);
    // Stands in for the relayer: any wallet can lock, settle and refund.
    const relayer = await freshWallet(provider);
    const feeKeeper = await freshWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: business.words,
      },
      provider,
    );

    let scriptAddress = "";

    // The protocol owner (here the business wallet) launches Settings.
    const launch = await launchSettings({ provider, wallet: business.wallet, network });
    await submit(launch.built, business.address);
    const settings = new ProtocolSettings({
      provider,
      wallet: business.wallet,
      network,
      deployment: launch.deployment,
    });

    const feeAddress = feeKeeper.address;
    const forWallet = (wallet: MeshWallet) =>
      new Contract({
        provider,
        network,
        wallet,
        settings: settings.ref,
        feeBps: 300,
        feeAddress,
        // Short raises on the devnet; mainnet and preprod use 7 to 90 days.
        minDurationMs: 60_000,
        maxDurationMs: 90 * 86_400_000,
        ttlMs: 120_000,
      });
    const biz = forWallet(business.wallet);
    const bak = forWallet(backer.wallet);
    const bak2 = forWallet(backer2.wallet);
    const rel = forWallet(relayer.wallet);
    scriptAddress = biz.script.address;

    async function submit(built: BuiltTx, address: string) {
      await built.sign();
      try {
        await built.submit();
      } catch (err) {
        // Surface the ledger's reason, which the plan error only wraps.
        const e = err as { details?: unknown; cause?: unknown };
        console.error("submit failed:", JSON.stringify(e.details ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), e.cause);
        throw err;
      }
      await waitForTx(provider, built.txHash, address);
      // Most actions touch the Cenote address too: wait until the indexer shows
      // it there, so the next read sees the new state, not the spent one.
      const outputs = await provider.fetchUTxOs(built.txHash);
      if (scriptAddress && outputs.some((u) => u.output.address === scriptAddress)) {
        await waitForTx(provider, built.txHash, scriptAddress);
      }
      return built.txHash;
    }
    const raiseOf = async (c: CenoteContract, id: string) => {
      const found = await c.raise(id);
      if (!found) throw new Error(`raise ${id} not found`);
      return found;
    };

    const lovelaceAt = async (address: string) =>
      (await provider.fetchAddressUTxOs(address)).reduce(
        (n, u) => n + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
        0n,
      );
    const fails = (run: () => Promise<unknown>) => expect(run()).rejects.toThrow();

    // ---- A raise that locks at its minimum, settles, pays out, and is claimed ----
    const now = await chainTime(provider);
    const created = await biz.createRaise({
      goal: 30n * ADA,
      minTarget: 20n * ADA,
      sharePrice: 10n * ADA,
      deadline: now + 30 * 60_000,
      // A loan: each 10 ADA share is owed 11 ADA in total.
      owedPerShare: 11n * ADA,
      termsHash: sha("11"),
      docsHash: sha("22"),
    });
    await submit(created.built, business.address);
    const id = created.id;
    expect((await raiseOf(bak, id)).raise).toMatchObject({
      status: "open",
      minTarget: 20n * ADA,
      businessAddress: business.address,
    });

    // Backer signs the terms; business approves with a sealed key.
    await submit(await bak.signAgreement(await raiseOf(bak, id), sha("33")), backer.address);
    const [agreement] = await biz.agreements(id);
    expect(agreement?.agreement.sealedKey).toBeNull();
    await submit(await biz.approve(agreement!, await raiseOf(biz, id), "ab".repeat(104)), business.address);
    expect((await bak.agreements(id))[0]?.agreement.sealedKey).toBe("ab".repeat(104));

    // Backer backs 1 share: not enough to lock yet.
    await submit(await bak.back(await raiseOf(bak, id), 1n), backer.address);
    await fails(async () => rel.lock(await raiseOf(rel, id), await rel.backings(id)));
    // More than the goal in one backing is refused.
    await fails(async () => submit(await bak.back(await raiseOf(bak, id), 4n), backer.address));

    // Backer 2 backs 1, takes it back, and backs again. Nobody else can take it.
    await submit(await bak2.back(await raiseOf(bak2, id), 1n), backer2.address);
    const theirs = (await bak.backings(id)).find((b) => b.backing.backer === backer2.address)!;
    await fails(async () =>
      submit(await bak.cancelBacking(theirs, await raiseOf(bak, id)), backer.address),
    );
    await submit(await bak2.cancelBacking(theirs, await raiseOf(bak2, id)), backer2.address);
    expect((await bak2.backings(id)).length).toBe(1);
    await submit(await bak2.back(await raiseOf(bak2, id), 1n), backer2.address);

    // 20 of 30 ADA backed reaches the minimum: anyone (the relayer) locks it.
    await submit(await rel.lock(await raiseOf(rel, id), await rel.backings(id)), relayer.address);
    expect((await raiseOf(rel, id)).raise.status).toBe("funded");
    // Locked: no new backings, and no taking a backing back.
    await fails(async () => submit(await bak.back(await raiseOf(bak, id), 1n), backer.address));
    const mine = (await bak.backings(id)).find((b) => b.backing.backer === backer.address)!;
    await fails(async () =>
      submit(await bak.cancelBacking(mine, await raiseOf(bak, id)), backer.address),
    );
    // A locked raise cannot be refunded or cancelled.
    await fails(async () =>
      submit(await rel.refund(await raiseOf(rel, id), await rel.backings(id)), relayer.address),
    );
    await fails(async () => submit(await biz.cancel(await raiseOf(biz, id)), business.address));

    // Settle: shares to each backer, the money (less 3% and the relay fee) to
    // the business, 3% to the fee address.
    const businessBefore = await lovelaceAt(business.address);
    const feeBefore = await lovelaceAt(feeAddress);
    await submit(await rel.settle(await raiseOf(rel, id), await rel.backings(id)), relayer.address);
    const { fee, business: toBusiness } = settlementFees(20n * ADA, 300);
    expect(await lovelaceAt(business.address)).toBe(businessBefore + toBusiness);
    // 3% of 20 ADA is 0.6 ADA; the output is topped up to the ledger minimum of 1 ADA.
    expect(await lovelaceAt(feeAddress)).toBe(feeBefore + (fee > ADA ? fee : ADA));
    expect(await rel.backings(id)).toEqual([]);
    expect((await raiseOf(rel, id)).raise.raised).toBe(20n * ADA);
    expect((await bak.walletShares(id)).get(0)).toBe(1n);
    expect((await bak2.walletShares(id)).get(0)).toBe(1n);

    // Business deposits 1 ADA per issued share (2); backer claims for theirs.
    await submit(await biz.deposit(await raiseOf(biz, id), ADA), business.address);
    const [round0] = await bak.payouts(id);
    expect(round0?.payout).toEqual({ id, round: 0, perShare: ADA });
    await submit(await bak.claim(round0!, 1n), backer.address);
    const shares = await bak.walletShares(id);
    expect(shares.get(0) ?? 0n).toBe(0n);
    expect(shares.get(1)).toBe(1n);
    // The rolled share cannot claim round 0 again.
    const [again] = await bak.payouts(id);
    await fails(() => bak.claim(again!, 1n));

    // The raise counts what it has paid and stops at what it owes.
    expect((await raiseOf(biz, id)).raise.paidPerShare).toBe(ADA);
    await fails(async () => biz.deposit(await raiseOf(biz, id), 10n * ADA + 1n));
    await submit(await biz.deposit(await raiseOf(biz, id), 10n * ADA), business.address);
    const repaid = (await raiseOf(biz, id)).raise;
    expect(repaid.paidPerShare).toBe(11n * ADA);
    expect(isRepaid(repaid)).toBe(true);
    await fails(async () => biz.deposit(await raiseOf(biz, id), 1n));

    // Backer closes the agreement.
    await submit(await bak.closeAgreement((await bak.agreements(id))[0]!), backer.address);
    expect(await bak.agreements(id)).toEqual([]);

    // ---- A cancelled raise refunds in full, for free ----
    const c2 = await biz.createRaise({
      goal: 50n * ADA,
      sharePrice: 5n * ADA,
      deadline: (await chainTime(provider)) + 30 * 60_000,
      termsHash: sha("44"),
      docsHash: sha("55"),
    });
    await submit(c2.built, business.address);
    await submit(await bak.back(await raiseOf(bak, c2.id), 2n), backer.address);
    await fails(async () => submit(await bak.cancel(await raiseOf(bak, c2.id)), backer.address));
    await submit(await biz.cancel(await raiseOf(biz, c2.id)), business.address);
    const backerBefore = await lovelaceAt(backer.address);
    // The relayer's own pass picks it up and refunds it.
    const pass = await relayOnce(
      rel,
      (built) => submit(built, relayer.address),
      await chainTime(provider),
      () => {},
    );
    expect(pass).toEqual({ done: 1, failed: 0 });
    // Everything the backing held: 10 ADA plus its 2 ADA deposit.
    expect(await lovelaceAt(backer.address)).toBe(backerBefore + 12n * ADA);
    expect(await rel.backings(c2.id)).toEqual([]);

    // ---- A raise that misses its deadline refunds; pausing never blocks it ----
    const shortDeadline = (await chainTime(provider)) + 90_000;
    const c3 = await biz.createRaise({
      goal: 100n * ADA,
      sharePrice: 10n * ADA,
      deadline: shortDeadline,
      termsHash: sha("66"),
      docsHash: sha("77"),
    });
    await submit(c3.built, business.address);
    expect((await raiseOf(bak, c3.id)).raise.minTarget).toBe(70n * ADA);
    await submit(await bak.back(await raiseOf(bak, c3.id), 1n), backer.address);
    // Too early to refund: valid only after the deadline, so the ledger refuses it now.
    await fails(async () =>
      submit(await rel.refund(await raiseOf(rel, c3.id), await rel.backings(c3.id)), relayer.address),
    );

    // Pause: new money is refused, exits still work.
    const proposal = await settings.proposePaused(true);
    await submit(proposal.built, business.address);
    await waitUntil(provider, proposal.applyAfter);
    await submit(await settings.apply(), business.address);
    expect((await settings.read()).paused).toBe(true);
    await fails(async () => submit(await bak.back(await raiseOf(bak, c3.id), 1n), backer.address));

    await waitUntil(provider, shortDeadline + 2_000);
    await submit(await rel.refund(await raiseOf(rel, c3.id), await rel.backings(c3.id)), relayer.address);
    expect(await rel.backings(c3.id)).toEqual([]);
  }, 900_000);
});
