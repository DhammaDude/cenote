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
// VITE_PROVIDER_URL overrides it with any Blockfrost-compatible endpoint.
const providerUrl =
  (env.VITE_PROVIDER_URL ?? "").trim().replace(/\/+$/, "") ||
  (demeterKey && deployment
    ? `https://${demeterKey}.cardano-${deployment.network}.blockfrost-m1.demeter.run/api/v0`
    : "");

export const isDevnet = indexerUrl !== "";

export function configProblem(): string | null {
  if (deployment === null) {
    return "No deployment found. Run `just -f off-chain/Justfile deploy` first (see README).";
  }
  if (!isDevnet && !/^https:\/\//.test(providerUrl)) {
    return "Set VITE_DEMETER_API_KEY in app/.env.local (see app/.env.example).";
  }
  return null;
}

export type Provider = BlockfrostProvider | YaciProvider;

let cached: { provider: Provider; network: NetworkInput } | null = null;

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
    cached = { provider: new BlockfrostProvider(providerUrl), network: deployment.network };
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
