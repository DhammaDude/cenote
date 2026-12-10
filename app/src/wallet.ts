// Ported from Hearth (Anarchologic Labs, Crowd-Funding-D-App src/lib/wallet.ts).
// Cenote changes: none.
export interface Cip30SignDataResult {
  signature: string;
  key?: string;
}

export interface Cip30Api {
  getChangeAddress: () => Promise<string>;
  signData: (address: string, payloadHex: string) => Promise<string | Cip30SignDataResult>;
  getNetworkId?: () => Promise<number>;
  signTx?: (txCborHex: string, partialSign?: boolean) => Promise<string>;
  submitTx?: (txCborHex: string) => Promise<string>;
}

export interface Cip30WalletProvider {
  enable: () => Promise<Cip30Api>;
  name?: string;
  icon?: string;
}

export interface WalletDescriptor {
  key: string;
  label: string;
}

export interface CardanoLikeEnv {
  cardano?: Record<string, Partial<Cip30WalletProvider>>;
}

export interface WalletSignResult {
  signatureHex: string;
  keyHex: string;
  scheme: 'cip30_cose_sign1' | 'captured_but_unverifiable';
}

export interface WalletTxCapabilities {
  canSignTx: boolean;
  canSubmitTx: boolean;
  canReadNetwork: boolean;
}

export type CardanoNetwork = 'mainnet' | 'preprod';

export const utf8ToHex = (value: string): string =>
  Array.from(new TextEncoder().encode(value))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

export function listAvailableWallets(env: CardanoLikeEnv = window as unknown as CardanoLikeEnv): WalletDescriptor[] {
  const cardano = env.cardano ?? {};

  return Object.entries(cardano)
    .filter(([, provider]) => typeof provider?.enable === 'function')
    .map(([key, provider]) => ({
      key,
      label: provider?.name?.trim() || key,
    }));
}

export async function connectWallet(
  walletKey: string,
  env: CardanoLikeEnv = window as unknown as CardanoLikeEnv,
): Promise<{ api: Cip30Api; changeAddress: string }> {
  const provider = env.cardano?.[walletKey] as Cip30WalletProvider | undefined;

  if (!provider?.enable) {
    throw new Error(`Wallet not found: ${walletKey}`);
  }

  const api = await provider.enable();
  const changeAddress = await api.getChangeAddress();
  return { api, changeAddress };
}

export function networkIdToLabel(networkId: number): CardanoNetwork | null {
  if (networkId === 1) return 'mainnet';
  if (networkId === 0) return 'preprod';
  return null;
}

export function parseExpectedNetwork(value: string | undefined): CardanoNetwork {
  return value?.trim().toLowerCase() === 'mainnet' ? 'mainnet' : 'preprod';
}

export async function assertWalletNetwork(api: Cip30Api, expected: CardanoNetwork): Promise<CardanoNetwork> {
  if (typeof api.getNetworkId !== 'function') {
    throw new Error('Wallet missing required capabilities: canReadNetwork');
  }

  const networkId = await api.getNetworkId();
  const actual = networkIdToLabel(networkId);

  if (!actual) {
    throw new Error(`Unsupported wallet network id: ${networkId}`);
  }

  if (actual !== expected) {
    throw new Error(`Wallet network mismatch: expected ${expected}, got ${actual}`);
  }

  return actual;
}

export function getWalletTxCapabilities(api: Cip30Api): WalletTxCapabilities {
  return {
    canSignTx: typeof api.signTx === 'function',
    canSubmitTx: typeof api.submitTx === 'function',
    canReadNetwork: typeof api.getNetworkId === 'function',
  };
}

export function assertWalletTxCapabilities(api: Cip30Api, required: Array<keyof WalletTxCapabilities>): void {
  const capabilities = getWalletTxCapabilities(api);
  const missing = required.filter((name) => !capabilities[name]);
  if (missing.length > 0) {
    throw new Error(`Wallet missing required capabilities: ${missing.join(', ')}`);
  }
}

export async function signAndSubmitTx(api: Cip30Api, txCborHex: string): Promise<{ signedTxHex: string; txHash: string }> {
  assertWalletTxCapabilities(api, ['canSignTx', 'canSubmitTx']);

  const signedTxHex = await api.signTx!(txCborHex, true);
  if (!signedTxHex || !signedTxHex.trim()) {
    throw new Error('Wallet returned an empty signed transaction payload.');
  }

  const txHash = await api.submitTx!(signedTxHex);
  if (!txHash || !txHash.trim()) {
    throw new Error('Wallet returned an empty transaction hash.');
  }

  return { signedTxHex, txHash };
}

export async function signAndSubmitTxOnNetwork(
  api: Cip30Api,
  txCborHex: string,
  expectedNetwork: CardanoNetwork,
): Promise<{ signedTxHex: string; txHash: string; network: CardanoNetwork }> {
  const network = await assertWalletNetwork(api, expectedNetwork);
  const submitted = await signAndSubmitTx(api, txCborHex);
  return {
    ...submitted,
    network,
  };
}

export async function signAndSubmitTxForMode(
  api: Cip30Api,
  txHex: string,
  isMock: boolean,
  expectedNetwork: CardanoNetwork,
): Promise<{ signedTxHex: string; txHash: string; network: CardanoNetwork }> {
  const network = await assertWalletNetwork(api, expectedNetwork);
  if (isMock) {
    const fakeHash = (txHex + '0'.repeat(64)).slice(0, 64);
    return { signedTxHex: txHex, txHash: fakeHash, network };
  }
  const submitted = await signAndSubmitTx(api, txHex);
  return { ...submitted, network };
}

export async function signAgreementHash(
  api: Cip30Api,
  address: string,
  agreementHash: string,
): Promise<WalletSignResult> {
  const payloadHex = utf8ToHex(agreementHash);
  const result = await api.signData(address, payloadHex);

  if (typeof result === 'string') {
    if (!result.trim()) {
      throw new Error('Wallet returned an empty signature payload.');
    }

    return {
      signatureHex: result,
      keyHex: '',
      scheme: 'captured_but_unverifiable',
    };
  }

  if (typeof result.signature !== 'string' || !result.signature.trim()) {
    throw new Error('Wallet returned invalid signature response.');
  }

  if (!result.key) {
    return {
      signatureHex: result.signature,
      keyHex: '',
      scheme: 'captured_but_unverifiable',
    };
  }

  return {
    signatureHex: result.signature,
    keyHex: result.key,
    scheme: 'cip30_cose_sign1',
  };
}
