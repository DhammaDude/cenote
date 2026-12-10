// The Cenote relayer, run as a process: `just relayer` (or npm run relayer).
// Ported pattern from Hearth's relayer (Anarchologic Labs, relayer/src/index.ts
// and config.ts): poll every POLL_INTERVAL_MS (default 30 s, at least 5 s),
// never start a pass while the last one is running, and refuse mainnet unless
// ALLOW_MAINNET=true.
//
// Its wallet only pays transaction fees and keeps the 0.25% relay fee; it never
// holds anyone's money. Give it its own throwaway wallet with RELAYER_MNEMONIC
// (in the gitignored .env.local); otherwise it signs with MNEMONIC.
//
//   RELAYER_ONCE=1        one pass, then exit (for tests and cron)
//   LOCK_LEAD_MS          lock a raise at its minimum this close to its deadline (1 hour)
//   REFUND_DELAY_MS       refund a missed raise this long after its deadline (24 hours)

import { CENOTE_DEPLOYMENT_FILE, createCenoteFromEnv, loadCenoteDeployment, loadEnv, waitForTx } from "./node.js";
import { DEFAULT_RELAYER_OPTIONS, relayOnce, type RelayerOptions } from "./relayer.js";
import { chainTime } from "./settings.js";

function number(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be a number >= ${min}`);
  return value;
}

async function main(): Promise<void> {
  const loaded = loadEnv();
  const relayerMnemonic = process.env.RELAYER_MNEMONIC?.trim();
  if (!loaded.ok) {
    throw new Error(`Missing configuration: ${loaded.missing.join(", ")}. See .env.example.`);
  }
  const env = relayerMnemonic ? { ...loaded.env, mnemonic: relayerMnemonic.split(/\s+/) } : loaded.env;
  if (env.network === "mainnet" && process.env.ALLOW_MAINNET?.trim().toLowerCase() !== "true") {
    throw new Error(
      "Mainnet (real ADA) is switched off: the contract has had an internal review only. " +
        "Set ALLOW_MAINNET=true only when you mean it.",
    );
  }
  const deployment = loadCenoteDeployment();
  if (deployment === null) throw new Error(`No deployment (${CENOTE_DEPLOYMENT_FILE} missing).`);

  const pollMs = number("POLL_INTERVAL_MS", 30_000, 5_000);
  const options: RelayerOptions = {
    lockLeadMs: number("LOCK_LEAD_MS", DEFAULT_RELAYER_OPTIONS.lockLeadMs, 0),
    refundDelayMs: number("REFUND_DELAY_MS", DEFAULT_RELAYER_OPTIONS.refundDelayMs, 0),
  };
  const { contract, provider, wallet } = await createCenoteFromEnv({ env, deployment });
  const address = await wallet.getChangeAddress();
  console.log(`[relayer] Cenote relayer on ${env.network}, wallet ${address.slice(0, 24)}...`);
  console.log(`[relayer] script ${contract.script.address}`);
  if (!relayerMnemonic) console.log("[relayer] RELAYER_MNEMONIC not set: signing with MNEMONIC.");

  const submit = async (built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  };
  const pass = async () => {
    const now = await chainTime(provider);
    return relayOnce(contract, submit as Parameters<typeof relayOnce>[1], now, console.log, options);
  };

  if (process.env.RELAYER_ONCE?.trim()) {
    const { failed } = await pass();
    process.exit(failed > 0 ? 1 : 0);
  }

  let running = false;
  const tick = async () => {
    if (running) {
      console.log("[relayer] Previous pass still running, skipping this tick.");
      return;
    }
    running = true;
    try {
      await pass();
    } catch (err) {
      console.error("[relayer] Pass failed:", err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  await tick();
  setInterval(() => void tick(), pollMs);
}

main().catch((err) => {
  console.error("[relayer]", err instanceof Error ? err.message : err);
  process.exit(1);
});
