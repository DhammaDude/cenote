import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
  guard,
  type IFetcher,
  type ISubmitter,
  mint,
  type NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxPart,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  action,
  addressData,
  type Agreement,
  agreementDatum,
  agreementName,
  decodeDatum,
  mintAction,
  type Payout,
  payoutDatum,
  payoutName,
  type Raise,
  raiseDatum,
  raiseId,
  shareName,
  stateName,
} from "./codec.js";

// Cenote transactions, built with Mesh's TxBuilder. Framework-agnostic (no
// `fs`), so a browser frontend imports it as it is. Every builder returns the
// built, UNSIGNED transaction: `await built.sign()` then `await built.submit()`
// with a wallet, or hand `built.tx` to your own signer. See spec/cenote.md §5.

export const LANGUAGE_VERSION = "V3" as const;

/** How long a transaction stays valid after the chain's "now". */
export const TX_TTL_MS = 10 * 60_000;

/** Lovelace kept in a payout UTxO beyond what share holders can claim. */
export const PAYOUT_MIN_ADA = 2_000_000n;

/**
 * Lovelace locked in a raise when created. Backing, refunds and withdrawal move
 * exactly the backed amount in and out, so this deposit must already cover the
 * datum at its largest (raised near the goal, several payout rounds).
 */
export const RAISE_ADA = 3_000_000n;

/**
 * Lovelace locked in an agreement when signed. The validator keeps its value
 * unchanged on approval, so it must already cover the larger approved datum
 * (with the sealed key); the backer takes it all back on close.
 */
export const AGREEMENT_ADA = 3_000_000n;

/** Lowest output the ledger takes for a plain ADA output. */
const MIN_FEE_OUTPUT = 1_000_000n;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The unparameterised Cenote validator from the bundled blueprint. */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then the off-chain one.",
    );
  }
  return findValidator(bundledBlueprint, "cenote.spend");
}

/** The Settings instance gating new money: its NFT and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type CenoteProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** Everything that fixes one Cenote deployment. */
export type CenoteConfig = {
  settings: SettingsRef;
  /** Protocol fee in basis points, 0 to 1000. */
  feeBps: number;
  /** Bech32 address receiving the protocol fee. */
  feeAddress: string;
};

export type CenoteScript = { code: string; policyId: string; address: string };

/** Apply a deployment's parameters to the validator. Pure. */
export function cenoteScript(config: CenoteConfig, network: NetworkInput): CenoteScript {
  if (!Number.isInteger(config.feeBps) || config.feeBps < 0 || config.feeBps > 1000) {
    throw new Error("feeBps must be a whole number from 0 to 1000");
  }
  const code = applyParamsToScript(getBundledValidator(), [
    config.settings.policyId,
    config.settings.tokenName,
    config.feeBps,
    addressData(config.feeAddress),
  ]);
  const policyId = resolveScriptHash(code, LANGUAGE_VERSION);
  const address = new TxBuilder({ network }).scriptAddress({ code, version: LANGUAGE_VERSION });
  return { code, policyId, address };
}

/** A genuine Cenote UTxO with its decoded datum. */
export type RaiseUtxo = { utxo: UTxO; raise: Raise };
export type PayoutUtxo = { utxo: UTxO; payout: Payout };
export type AgreementUtxo = { utxo: UTxO; agreement: Agreement };

export type NewRaise = {
  goal: bigint;
  sharePrice: bigint;
  /** POSIX ms. */
  deadline: number;
  termsHash: string;
  docsHash: string;
};

export type CenoteContractInput = CenoteConfig & {
  provider: CenoteProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** The chain's "now" in POSIX ms; defaults to the latest block's time. */
  now?: () => Promise<number>;
  /**
   * How long transactions stay valid, in ms (default TX_TTL_MS). A local devnet
   * only translates slots a few minutes ahead, so keep it short there.
   */
  ttlMs?: number;
};

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
const quantityOf = (utxo: UTxO, unit: string) =>
  BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export class CenoteContract {
  readonly script: CenoteScript;
  private readonly provider: CenoteProvider;
  private readonly wallet: TxWallet;
  private readonly config: CenoteConfig;
  private readonly builder: TxBuilder;
  private readonly now: () => Promise<number>;
  private readonly ttlMs: number;

  constructor(input: CenoteContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.config = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.script = cenoteScript(input, input.network);
    this.ttlMs = input.ttlMs ?? TX_TTL_MS;
    this.now =
      input.now ??
      (async () => Number((await this.provider.get("blocks/latest")).time) * 1000);
  }

  private get plutus() {
    return { code: this.script.code, version: LANGUAGE_VERSION };
  }

  private unit(name: string) {
    return this.script.policyId + name;
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.config.settings);
    if (utxo === undefined) {
      throw new Error(`Settings UTxO not found at ${this.config.settings.address}`);
    }
    return utxo;
  }

  /** Valid from now until TTL, but never reaching `deadline`. */
  private async beforeDeadline(deadline: number) {
    const now = await this.now();
    const until = Math.min(now + this.ttlMs, deadline - 1);
    if (until <= now) throw new Error("The raise's deadline has passed");
    return validity({ until });
  }

  /** The wallet's payment key hash. */
  async walletKeyHash(): Promise<string> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return keyHashOf(changeAddress);
  }

  // ------------------------------- queries -----------------------------------

  private async scriptUtxos(): Promise<UTxO[]> {
    return this.provider.fetchAddressUTxOs(this.script.address);
  }

  /** Every genuine raise: decoded, and holding its own state token. */
  async raises(): Promise<RaiseUtxo[]> {
    const found: RaiseUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = tryDecode(utxo);
      if (datum?.kind !== "raise") continue;
      if (quantityOf(utxo, this.unit(stateName(datum.raise.id))) !== 1n) continue;
      found.push({ utxo, raise: datum.raise });
    }
    return found;
  }

  async raise(id: string): Promise<RaiseUtxo | undefined> {
    return (await this.raises()).find((r) => r.raise.id === id);
  }

  async payouts(id: string): Promise<PayoutUtxo[]> {
    const found: PayoutUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = tryDecode(utxo);
      if (datum?.kind !== "payout" || datum.payout.id !== id) continue;
      const token = this.unit(payoutName(id, datum.payout.round));
      if (quantityOf(utxo, token) !== 1n) continue;
      found.push({ utxo, payout: datum.payout });
    }
    return found.sort((a, b) => a.payout.round - b.payout.round);
  }

  async agreements(id: string): Promise<AgreementUtxo[]> {
    const found: AgreementUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = tryDecode(utxo);
      if (datum?.kind !== "agreement" || datum.agreement.id !== id) continue;
      if (quantityOf(utxo, this.unit(agreementName(id))) !== 1n) continue;
      found.push({ utxo, agreement: datum.agreement });
    }
    return found;
  }

  /** Share tokens of raise `id` held by the wallet, by round. */
  async walletShares(id: string): Promise<Map<number, bigint>> {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const prefix = this.script.policyId + shareName(id, 0).slice(0, -4);
    const byRound = new Map<number, bigint>();
    for (const utxo of utxos) {
      for (const [unit, quantity] of Object.entries(utxo.value)) {
        if (!unit.startsWith(prefix) || unit.length !== prefix.length + 4) continue;
        const round = parseInt(unit.slice(-4), 16);
        byRound.set(round, (byRound.get(round) ?? 0n) + BigInt(quantity));
      }
    }
    return byRound;
  }

  // ------------------------------- raises ------------------------------------

  /** Create a raise owned by the wallet's key. Returns the tx and the raise id. */
  async createRaise(params: NewRaise): Promise<{ built: BuiltTx; id: string }> {
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const business = keyHashOf(changeAddress);
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const id = raiseId(seedRef);
    const raise: Raise = {
      id,
      business,
      goal: params.goal,
      sharePrice: params.sharePrice,
      deadline: params.deadline,
      termsHash: params.termsHash,
      docsHash: params.docsHash,
      raised: 0n,
      status: "open",
      rounds: 0,
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.createRaise(seedRef) },
          assets: { [stateName(id)]: 1n },
        }),
        output({
          address: this.script.address,
          value: { lovelace: RAISE_ADA, [this.unit(stateName(id))]: 1n },
          datum: { type: "inline", data: raiseDatum(raise) },
          label: "raise",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: business }),
        await this.beforeDeadline(params.deadline),
      ],
      { payer: this.wallet },
    );
    return { built, id };
  }

  /** Back a raise with `shares` shares; the share tokens go to the wallet. */
  async back({ utxo, raise }: RaiseUtxo, shares: bigint): Promise<BuiltTx> {
    const amount = shares * raise.sharePrice;
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.back(shares) } }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: { [shareName(raise.id, 0)]: shares },
        }),
        this.raiseOutput({ ...raise, raised: raise.raised + amount }, lovelaceOf(utxo) + amount),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        await this.beforeDeadline(raise.deadline),
      ],
      { payer: this.wallet },
    );
  }

  /** The business cancels an open raise before its deadline. */
  async cancel({ utxo, raise }: RaiseUtxo): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.cancel() } }),
        this.raiseOutput({ ...raise, status: "cancelled" }, lovelaceOf(utxo)),
        guard.pubKey({ keyHash: raise.business }),
        await this.beforeDeadline(raise.deadline),
      ],
      { payer: this.wallet },
    );
  }

  /** The business takes a full raise; the protocol fee goes to the fee address. */
  async withdraw({ utxo, raise }: RaiseUtxo): Promise<BuiltTx> {
    const fee = (raise.raised * BigInt(this.config.feeBps)) / 10_000n;
    const parts: TxPart[] = [
      spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.withdraw() } }),
      this.raiseOutput({ ...raise, status: "funded" }, lovelaceOf(utxo) - raise.raised),
      guard.pubKey({ keyHash: raise.business }),
    ];
    if (fee > 0n) {
      parts.push(
        output({
          address: this.config.feeAddress,
          value: { lovelace: fee > MIN_FEE_OUTPUT ? fee : MIN_FEE_OUTPUT },
          label: "fee",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  }

  /** Burn `shares` round-0 shares of a failed or cancelled raise for a refund. */
  async refund({ utxo, raise }: RaiseUtxo, shares: bigint): Promise<BuiltTx> {
    const amount = shares * raise.sharePrice;
    const parts: TxPart[] = [
      spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.refund(shares) } }),
      mint.plutus({
        script: this.plutus,
        redeemer: { data: mintAction.delegate() },
        assets: { [shareName(raise.id, 0)]: -shares },
      }),
      this.raiseOutput({ ...raise, raised: raise.raised - amount }, lovelaceOf(utxo) - amount),
    ];
    if (raise.status === "open") parts.push(validity({ from: raise.deadline + 1 }));
    return this.builder.build(parts, { payer: this.wallet });
  }

  /** The business deposits a payout of `perShare` lovelace for every share. */
  async deposit({ utxo, raise }: RaiseUtxo, perShare: bigint): Promise<BuiltTx> {
    const round = raise.rounds;
    const totalShares = raise.goal / raise.sharePrice;
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.deposit(perShare) } }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: { [payoutName(raise.id, round)]: 1n },
        }),
        this.raiseOutput({ ...raise, rounds: round + 1 }, lovelaceOf(utxo)),
        output({
          address: this.script.address,
          value: {
            lovelace: perShare * totalShares + PAYOUT_MIN_ADA,
            [this.unit(payoutName(raise.id, round))]: 1n,
          },
          datum: { type: "inline", data: payoutDatum({ id: raise.id, round, perShare }) },
          label: "payout",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: raise.business }),
      ],
      { payer: this.wallet },
    );
  }

  /** Claim a payout round with `shares` of that round's shares. */
  async claim({ utxo, payout }: PayoutUtxo, shares: bigint): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.claim(shares) } }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: {
            [shareName(payout.id, payout.round)]: -shares,
            [shareName(payout.id, payout.round + 1)]: shares,
          },
        }),
        output({
          address: this.script.address,
          value: {
            lovelace: lovelaceOf(utxo) - shares * payout.perShare,
            [this.unit(payoutName(payout.id, payout.round))]: 1n,
          },
          datum: { type: "inline", data: payoutDatum(payout) },
          label: "payout",
        }),
      ],
      { payer: this.wallet },
    );
  }

  // ------------------------------ agreements ---------------------------------

  /** The wallet signs a raise's terms, publishing its X25519 public key. */
  async signAgreement({ utxo, raise }: RaiseUtxo, backerKey: string): Promise<BuiltTx> {
    const backer = await this.walletKeyHash();
    const agreement: Agreement = {
      id: raise.id,
      backer,
      backerKey,
      termsHash: raise.termsHash,
      sealedKey: null,
    };
    return this.builder.build(
      [
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.signAgreement() },
          assets: { [agreementName(raise.id)]: 1n },
        }),
        output({
          address: this.script.address,
          value: { lovelace: AGREEMENT_ADA, [this.unit(agreementName(raise.id))]: 1n },
          datum: { type: "inline", data: agreementDatum(agreement) },
          label: "agreement",
        }),
        referenceInput({ utxo, label: "raise" }),
        guard.pubKey({ keyHash: backer }),
      ],
      { payer: this.wallet },
    );
  }

  /** The business approves an agreement with the document key sealed to the backer. */
  async approve(
    { utxo, agreement }: AgreementUtxo,
    raise: RaiseUtxo,
    sealedKey: string,
  ): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.plutus,
          redeemer: { data: action.approve(sealedKey) },
        }),
        output({
          address: this.script.address,
          value: { lovelace: lovelaceOf(utxo), [this.unit(agreementName(agreement.id))]: 1n },
          datum: { type: "inline", data: agreementDatum({ ...agreement, sealedKey }) },
          label: "agreement",
        }),
        referenceInput({ utxo: raise.utxo, label: "raise" }),
        guard.pubKey({ keyHash: raise.raise.business }),
      ],
      { payer: this.wallet },
    );
  }

  /** The backer closes their agreement and takes back its min-ADA. */
  async closeAgreement({ utxo, agreement }: AgreementUtxo): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.plutus,
          redeemer: { data: action.closeAgreement() },
        }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: { [agreementName(agreement.id)]: -1n },
        }),
        guard.pubKey({ keyHash: agreement.backer }),
      ],
      { payer: this.wallet },
    );
  }

  private raiseOutput(raise: Raise, lovelace: bigint) {
    return output({
      address: this.script.address,
      value: { lovelace, [this.unit(stateName(raise.id))]: 1n },
      datum: { type: "inline", data: raiseDatum(raise) },
      label: "raise",
    });
  }
}

function tryDecode(utxo: UTxO) {
  if (!utxo.output.plutusData) return undefined;
  try {
    return decodeDatum(utxo.output.plutusData);
  } catch {
    return undefined;
  }
}
