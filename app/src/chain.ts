import {
  BlockfrostProvider,
  customNetwork,
  type NetworkInput,
  type TxWallet,
  YaciProvider,
} from "@meshsdk/core";
import {
  CenoteContract,
  decodeSettings,
  findSettingsUtxo,
  type SettingsDeployment,
  settingsRefFor,
} from "cenote-off-chain";

// Chain access for the browser: the provider (Demeter on public networks, a
// local Yaci devnet when VITE_INDEXER_URL is set), the deployment, and wallets.

export type Deployment = {
  network: "preview" | "preprod" | "mainnet";
  settings: SettingsDeployment;
  feeBps: number;
  feeAddress: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  policyId?: string;
  address?: string;
};

declare const __CENOTE_DEPLOYMENT__: Deployment | null;

export const deployment: Deployment | null = __CENOTE_DEPLOYMENT__;

const env = import.meta.env as Record<string, string | undefined>;
const indexerSetting = (env.VITE_INDEXER_URL ?? "").trim();
// A relative URL (the dev server's /yaci proxy) is resolved against the page.
const indexerUrl =
  indexerSetting && typeof window !== "undefined"
    ? new URL(indexerSetting, window.location.origin).toString()
    : indexerSetting;
const demeterKey = (env.VITE_DEMETER_API_KEY ?? "").trim();
// Same endpoint shape the off-chain CLI uses (off-chain/src/node.ts);
// VITE_PROVIDER_URL overrides it with any Blockfrost-compatible endpoint. A
// path such as /api/chain is the hosted site's own relay, which adds the
// provider key on the server so it never reaches the page.
const providerSetting = (env.VITE_PROVIDER_URL ?? "").trim().replace(/\/+$/, "");
const relayed = providerSetting.startsWith("/");
const providerUrl =
  (relayed && typeof window !== "undefined" ? `${window.location.origin}${providerSetting}` : providerSetting) ||
  (demeterKey && deployment
    ? `https://${demeterKey}.cardano-${deployment.network}.blockfrost-m1.demeter.run/api/v0`
    : "");

export const isDevnet = indexerUrl !== "";

export function configProblem(): string | null {
  if (deployment === null) {
    return "No deployment found. Run `just -f off-chain/Justfile deploy` first (see README).";
  }
  if (!isDevnet && !relayed && !/^https:\/\//.test(providerUrl)) {
    return "Set VITE_DEMETER_API_KEY in app/.env.local (see app/.env.example).";
  }
  return null;
}

export type Provider = BlockfrostProvider | YaciProvider;

let cached: { provider: Provider; network: NetworkInput } | null = null;

const READS = new Set(["get", "fetchAddressUTxOs", "fetchUTxOs", "fetchAssetAddresses", "fetchTxInfo"]);
const READ_TTL_MS = 5_000;

/**
 * Free provider plans rate-limit bursts (HTTP 429), and a page load reads the
 * same addresses several times (React runs effects twice in development, and
 * several panels ask at once). Identical reads within a few seconds share one
 * request; a failed read is retried with a short backoff. Writes (submit,
 * evaluate) pass straight through.
 */
function calm<T extends object>(provider: T): T {
  const memo = new Map<string, { at: number; value: Promise<unknown> }>();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Reads go out one at a time with a small gap: Mesh turns a rate-limited
  // page into an empty list rather than an error, so bursts must not happen.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <R,>(task: () => Promise<R>): Promise<R> => {
    const run = queue.then(task, task);
    queue = run.then(() => sleep(120), () => sleep(120));
    return run;
  };
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const original = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !READS.has(prop) || typeof original !== "function") return original;
      return (...args: unknown[]) => {
        const key = `${prop}:${JSON.stringify(args)}`;
        const hit = memo.get(key);
        if (hit && Date.now() - hit.at < READ_TTL_MS) return hit.value;
        const value = (async () => {
          for (let attempt = 0; ; attempt++) {
            try {
              return await serial(() => (original as (...a: unknown[]) => Promise<unknown>).apply(target, args));
            } catch (err) {
              if (attempt >= 3) throw err;
              await sleep(1200 * (attempt + 1));
            }
          }
        })();
        memo.set(key, { at: Date.now(), value });
        // Never keep a failure or an empty list: it may be a rate-limited page.
        value.then(
          (v) => Array.isArray(v) && v.length === 0 && memo.delete(key),
          () => memo.delete(key),
        );
        return value;
      };
    },
  });
}

/** The provider and the network its transactions are built for. */
export async function chain(): Promise<{ provider: Provider; network: NetworkInput }> {
  if (cached) return cached;
  if (deployment === null) throw new Error("No deployment");
  if (isDevnet) {
    const provider = new YaciProvider(indexerUrl);
    const block = await provider.get("blocks/latest");
    cached = {
      provider,
      network: customNetwork({
        name: "devnet",
        systemStart: Number(block.time) * 1000 - Number(block.slot) * 1000,
        slotLengthMs: 1000,
        epochLength: 600,
      }),
    };
  } else {
    cached = { provider: calm(new BlockfrostProvider(providerUrl)), network: deployment.network };
  }
  return cached;
}

export const networkId = () => (deployment?.network === "mainnet" ? 1 : 0);

export function settingsRef() {
  if (deployment === null) throw new Error("No deployment");
  return settingsRefFor(deployment.settings, networkId());
}

/** Build a contract for a wallet (a CIP-30 API), or read-only with none. */
export async function contractFor(wallet: TxWallet | null): Promise<CenoteContract> {
  if (deployment === null) throw new Error("No deployment");
  const { provider, network } = await chain();
  return new CenoteContract({
    provider,
    network,
    // Read-only views never sign; any wallet-shaped stub serves for queries.
    wallet: wallet ?? { getChangeAddress: async () => deployment!.feeAddress },
    settings: settingsRef(),
    feeBps: deployment.feeBps,
    feeAddress: deployment.feeAddress,
    minDurationMs: deployment.minDurationMs,
    maxDurationMs: deployment.maxDurationMs,
    ttlMs: isDevnet ? 120_000 : undefined,
  });
}

/** Whether the protocol is paused for new money. */
export async function isPaused(): Promise<boolean | null> {
  const { provider } = await chain();
  const utxo = await findSettingsUtxo(provider, settingsRef());
  if (!utxo?.output.plutusData) return null;
  return decodeSettings(utxo.output.plutusData).state.paused;
}

export async function chainNow(): Promise<number> {
  const { provider } = await chain();
  return Number((await provider.get("blocks/latest")).time) * 1000;
}

// --------------------------------- wallets -----------------------------------

export type Cip30Api = {
  getChangeAddress(): Promise<string>;
  getNetworkId(): Promise<number>;
  getUtxos(): Promise<string[] | undefined>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  signData(address: string, payload: string): Promise<string | { signature: string; key?: string }>;
  submitTx(tx: string): Promise<string>;
};

type Injected = {
  name: string;
  icon: string;
  apiVersion?: string;
  enable(): Promise<Cip30Api>;
};

export type InstalledWallet = { id: string; name: string; icon: string };

export function installedWallets(): InstalledWallet[] {
  const cardano = (window as unknown as { cardano?: Record<string, Injected> }).cardano ?? {};
  return Object.entries(cardano)
    .filter(([, w]) => w && typeof w.enable === "function" && typeof w.name === "string")
    .map(([id, w]) => ({ id, name: w.name, icon: w.icon }));
}

export async function enableWallet(id: string): Promise<Cip30Api> {
  const cardano = (window as unknown as { cardano?: Record<string, Injected> }).cardano ?? {};
  const injected = cardano[id];
  if (!injected) throw new Error("Wallet not found");
  const api = await injected.enable();
  const walletNetwork = await api.getNetworkId();
  if (walletNetwork !== networkId()) {
    throw new Error(
      `Your wallet is on ${walletNetwork === 1 ? "mainnet" : "a test network"}; ` +
        `Cenote here runs on ${deployment?.network ?? "a test network"}. Switch networks in the wallet.`,
    );
  }
  return api;
}
