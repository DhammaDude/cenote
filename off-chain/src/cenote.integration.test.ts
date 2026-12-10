import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { type CenoteContract, CenoteContract as Contract, hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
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
  it("runs raises, payouts and agreements end to end", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const business = await freshWallet(provider);
    const backer = await freshWallet(provider);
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

    const feeAddress = business.address;
    const forWallet = (wallet: MeshWallet) =>
      new Contract({
        provider,
        network,
        wallet,
        settings: settings.ref,
        feeBps: 100,
        feeAddress,
        ttlMs: 120_000,
      });
    const biz = forWallet(business.wallet);
    const bak = forWallet(backer.wallet);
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

    // ---- A raise that fills, pays out, and is claimed ----
    const now = await chainTime(provider);
    const created = await biz.createRaise({
      goal: 30n * ADA,
      sharePrice: 10n * ADA,
      deadline: now + 30 * 60_000,
      termsHash: sha("11"),
      docsHash: sha("22"),
    });
    await submit(created.built, business.address);
    const id = created.id;
    expect((await raiseOf(bak, id)).raise.status).toBe("open");

    // Backer signs the terms; business approves with a sealed key.
    await submit(await bak.signAgreement(await raiseOf(bak, id), sha("33")), backer.address);
    const [agreement] = await biz.agreements(id);
    expect(agreement?.agreement.sealedKey).toBeNull();
    await submit(await biz.approve(agreement!, await raiseOf(biz, id), "ab".repeat(104)), business.address);
    expect((await bak.agreements(id))[0]?.agreement.sealedKey).toBe("ab".repeat(104));

    // Back 2 shares, then 1 more to fill it.
    await submit(await bak.back(await raiseOf(bak, id), 2n), backer.address);
    expect((await bak.walletShares(id)).get(0)).toBe(2n);
    // Over the cap is rejected by the script.
    await expect(bak.back(await raiseOf(bak, id), 2n)).rejects.toThrow();
    await submit(await bak.back(await raiseOf(bak, id), 1n), backer.address);
    expect((await raiseOf(bak, id)).raise.raised).toBe(30n * ADA);

    // Only the business can withdraw; then it is Funded.
    // Built by the backer, it still needs the business's signature: refused.
    await expect(
      (async () => submit(await bak.withdraw(await raiseOf(bak, id)), backer.address))(),
    ).rejects.toThrow();
    await submit(await biz.withdraw(await raiseOf(biz, id)), business.address);
    expect((await raiseOf(biz, id)).raise.status).toBe("funded");

    // Business deposits 1 ADA per share; backer claims for all 3 shares.
    await submit(await biz.deposit(await raiseOf(biz, id), ADA), business.address);
    const [round0] = await bak.payouts(id);
    expect(round0?.payout).toEqual({ id, round: 0, perShare: ADA });
    await submit(await bak.claim(round0!, 3n), backer.address);
    const shares = await bak.walletShares(id);
    expect(shares.get(0) ?? 0n).toBe(0n);
    expect(shares.get(1)).toBe(3n);
    // The rolled shares cannot claim round 0 again.
    const [again] = await bak.payouts(id);
    await expect(bak.claim(again!, 3n)).rejects.toThrow();

    // Backer closes the agreement.
    await submit(await bak.closeAgreement((await bak.agreements(id))[0]!), backer.address);
    expect(await bak.agreements(id)).toEqual([]);

    // ---- A cancelled raise refunds ----
    const c2 = await biz.createRaise({
      goal: 50n * ADA,
      sharePrice: 5n * ADA,
      deadline: (await chainTime(provider)) + 30 * 60_000,
      termsHash: sha("44"),
      docsHash: sha("55"),
    });
    await submit(c2.built, business.address);
    await submit(await bak.back(await raiseOf(bak, c2.id), 2n), backer.address);
    await expect(
      (async () => submit(await bak.cancel(await raiseOf(bak, c2.id)), backer.address))(),
    ).rejects.toThrow();
    await submit(await biz.cancel(await raiseOf(biz, c2.id)), business.address);
    await submit(await bak.refund(await raiseOf(bak, c2.id), 2n), backer.address);
    expect((await raiseOf(bak, c2.id)).raise.raised).toBe(0n);

    // ---- A raise that misses its deadline refunds; pausing never blocks it ----
    const shortDeadline = (await chainTime(provider)) + 60_000;
    const c3 = await biz.createRaise({
      goal: 100n * ADA,
      sharePrice: 10n * ADA,
      deadline: shortDeadline,
      termsHash: sha("66"),
      docsHash: sha("77"),
    });
    await submit(c3.built, business.address);
    await submit(await bak.back(await raiseOf(bak, c3.id), 1n), backer.address);
    // Too early to refund: valid only after the deadline, so the ledger refuses it now.
    await expect(
      (async () => submit(await bak.refund(await raiseOf(bak, c3.id), 1n), backer.address))(),
    ).rejects.toThrow();

    // Pause: new money is refused, exits still work.
    const proposal = await settings.proposePaused(true);
    await submit(proposal.built, business.address);
    await waitUntil(provider, proposal.applyAfter);
    await submit(await settings.apply(), business.address);
    expect((await settings.read()).paused).toBe(true);
    await expect(bak.back(await raiseOf(bak, c3.id), 1n)).rejects.toThrow();

    await waitUntil(provider, shortDeadline + 2_000);
    await submit(await bak.refund(await raiseOf(bak, c3.id), 1n), backer.address);
    expect((await raiseOf(bak, c3.id)).raise.raised).toBe(0n);
  }, 900_000);
});
