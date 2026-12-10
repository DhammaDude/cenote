import { MeshWallet, YaciProvider } from "@meshsdk/core";

// DEVNET ONLY. A throwaway CIP-30 wallet for clicking through the app on a
// local Yaci devnet: a fresh random mnemonic per browser tab (sessionStorage),
// funded from the devnet faucet. It is injected as window.cardano.cenoteDevnet
// and goes through the same CIP-30 calls a real wallet extension answers.
// main.tsx loads this module only when VITE_INDEXER_URL points at a devnet,
// so a preprod or mainnet build never contains it.

type Api = {
  getChangeAddress(): Promise<string>;
  getNetworkId(): Promise<number>;
  getUtxos(): Promise<string[]>;
  getCollateral(): Promise<string[]>;
  getUsedAddresses(): Promise<string[]>;
  getUnusedAddresses(): Promise<string[]>;
  getRewardAddresses(): Promise<string[]>;
  getBalance(): Promise<string>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  signData(address: string, payload: string): Promise<{ signature: string; key: string }>;
  submitTx(tx: string): Promise<string>;
};

export function installDevWallet(indexerUrl: string, adminUrl: string, slot = "0") {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  const storageKey = `cenote-devnet-mnemonic-${slot}`;
  let phrase = sessionStorage.getItem(storageKey);
  if (!phrase) {
    const brewed = MeshWallet.brew();
    phrase = Array.isArray(brewed) ? brewed.join(" ") : brewed;
    sessionStorage.setItem(storageKey, phrase);
  }
  const words = phrase.split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });

  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      await wallet.init();
      const address = await wallet.getChangeAddress();
      const utxos = await provider.fetchAddressUTxOs(address);
      if (utxos.length === 0) {
        await provider.addressTopup(address, "10000");
        for (let i = 0; i < 30 && (await provider.fetchAddressUTxOs(address)).length === 0; i++) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    })());

  const api: Api = {
    getChangeAddress: () => wallet.getChangeAddressHex(),
    getNetworkId: async () => 0,
    getUtxos: () => wallet.getUtxosHex(),
    getCollateral: async () => [],
    getUsedAddresses: async () => [await wallet.getChangeAddressHex()],
    getUnusedAddresses: async () => [],
    getRewardAddresses: async () => [],
    getBalance: async () => "00",
    signTx: (tx, partial = false) => wallet.signTx(tx, partial, false),
    // CIP-30 passes the address as hex; MeshWallet signs with its own bech32 address.
    // CIP-30 passes the payload as hex; MeshWallet takes the text itself.
    signData: async (_address, payload) =>
      wallet.signData(new TextDecoder().decode(Uint8Array.from(payload.match(/../g) ?? [], (h) => parseInt(h, 16))), await wallet.getChangeAddress()),
    submitTx: (tx) => provider.submitTx(tx),
  };

  const cardano = ((window as unknown as { cardano?: Record<string, unknown> }).cardano ??= {});
  cardano[`cenoteDevnet${slot}`] = {
    name: `Devnet test wallet ${slot}`,
    icon: "",
    apiVersion: "1",
    enable: async () => {
      await init();
      return api;
    },
    isEnabled: async () => true,
  };
}
