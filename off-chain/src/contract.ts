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
  type Backing,
  backingDatum,
  backingName,
  decodeDatum,
  mintAction,
  type Payout,
  payoutDatum,
  payoutName,
  paymentKeyOf,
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
 * Lovelace locked in a raise when created. The raise's value never changes
 * afterwards, so this must already cover the datum at its largest.
 */
export const RAISE_ADA = 3_000_000n;

/**
 * Lovelace a backing carries on top of what it backs (the validator's
 * `backing_deposit`). It is returned with the shares, or with the refund.
 */
export const BACKING_DEPOSIT = 2_000_000n;

/** Relay fee on a settlement: 0.25%, at least 1 ADA (the validator's). */
export const RELAY_BPS = 25n;
export const RELAY_MIN = 1_000_000n;

/** Deadline limits of a mainnet or preprod deployment: 7 to 90 days. */
export const DAY_MS = 86_400_000;
export const MIN_DURATION_MS = 7 * DAY_MS;
export const MAX_DURATION_MS = 90 * DAY_MS;
export const DEFAULT_DURATION_MS = 30 * DAY_MS;

/** A new raise's minimum target, as a share of its goal, unless set: 75%. */
export const DEFAULT_MIN_TARGET_BPS = 7_500n;

/** Backings settled or refunded in one transaction. */
export const BATCH_SIZE = 8;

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
  /** Protocol fee in basis points, 0 to 1000, taken when backings settle. */
  feeBps: number;
  /** Bech32 address receiving the protocol fee. */
  feeAddress: string;
  /** Shortest and longest a raise may run, in ms (default 7 and 90 days). */
  minDurationMs?: number;
  maxDurationMs?: number;
};

export type CenoteScript = { code: string; policyId: string; address: string };

/** Apply a deployment's parameters to the validator. Pure. */
export function cenoteScript(config: CenoteConfig, network: NetworkInput): CenoteScript {
  if (!Number.isInteger(config.feeBps) || config.feeBps < 0 || config.feeBps > 1000) {
    throw new Error("feeBps must be a whole number from 0 to 1000");
  }
  const { min, max } = durations(config);
  const code = applyParamsToScript(getBundledValidator(), [
    config.settings.policyId,
    config.settings.tokenName,
    config.feeBps,
    addressData(config.feeAddress),
    min,
    max,
  ]);
  const policyId = resolveScriptHash(code, LANGUAGE_VERSION);
  const address = new TxBuilder({ network }).scriptAddress({ code, version: LANGUAGE_VERSION });
  return { code, policyId, address };
}

function durations(config: CenoteConfig) {
  const min = config.minDurationMs ?? MIN_DURATION_MS;
  const max = config.maxDurationMs ?? MAX_DURATION_MS;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) {
    throw new Error("minDurationMs and maxDurationMs must be whole ms with min <= max");
  }
  return { min, max };
}

/** Protocol and relay fees on settling `amount` lovelace. */
export function settlementFees(amount: bigint, feeBps: number) {
  const fee = (amount * BigInt(feeBps)) / 10_000n;
  const percent = (amount * RELAY_BPS) / 10_000n;
  const relay = percent > RELAY_MIN ? percent : RELAY_MIN;
  const business = amount - fee - relay;
  return { fee, relay, business: business > 0n ? business : 0n };
}

/** A genuine Cenote UTxO with its decoded datum. */
export type RaiseUtxo = { utxo: UTxO; raise: Raise };
export type PayoutUtxo = { utxo: UTxO; payout: Payout };
export type AgreementUtxo = { utxo: UTxO; agreement: Agreement };
export type BackingUtxo = { utxo: UTxO; backing: Backing };

export type NewRaise = {
  goal: bigint;
  /** Defaults to 75% of the goal, rounded down to whole shares. */
  minTarget?: bigint;
  sharePrice: bigint;
  /** POSIX ms. */
  deadline: number;
  termsHash: string;
  docsHash: string;
  /** Where settled money goes; defaults to the wallet's change address. */
  businessAddress?: string;
  /**
   * Lovelace owed per share in total (a loan: principal plus scheduled interest;
   * a capped revenue share: the cap). 0 or omitted: no total. At least the share price.
   */
  owedPerShare?: bigint;
};

/** Lovelace per share still to pay, or null when the raise sets no total. */
export function remainingPerShare(raise: Raise): bigint | null {
  if (raise.owedPerShare === 0n) return null;
  const left = raise.owedPerShare - raise.paidPerShare;
  return left > 0n ? left : 0n;
}

/** True once deposits have reached the total a raise owes per share. */
export function isRepaid(raise: Raise): boolean {
  return remainingPerShare(raise) === 0n;
}

/** The default minimum target: 75% of the goal, in whole shares, at least one. */
export function defaultMinTarget(goal: bigint, sharePrice: bigint): bigint {
  const shares = (goal * DEFAULT_MIN_TARGET_BPS) / 10_000n / sharePrice;
  return (shares > 0n ? shares : 1n) * sharePrice;
}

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

/** Ledger order of inputs: by transaction hash, then output index. */
export function byOutRef<T extends { utxo: UTxO }>(a: T, b: T): number {
  if (a.utxo.input.txHash !== b.utxo.input.txHash) {
    return a.utxo.input.txHash < b.utxo.input.txHash ? -1 : 1;
  }
  return a.utxo.input.outputIndex - b.utxo.input.outputIndex;
}

/** The backed lovelace of some backings. */
export const backedOf = (backings: BackingUtxo[], sharePrice: bigint) =>
  backings.reduce((total, b) => total + b.backing.shares * sharePrice, 0n);

function networkId(network: NetworkInput): 0 | 1 {
  return network === "mainnet" ? 1 : 0;
}

export class CenoteContract {
  readonly script: CenoteScript;
  private readonly provider: CenoteProvider;
  private readonly wallet: TxWallet;
  private readonly config: CenoteConfig;
  private readonly builder: TxBuilder;
  private readonly now: () => Promise<number>;
  private readonly ttlMs: number;
  private readonly networkId: 0 | 1;

  constructor(input: CenoteContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.config = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.script = cenoteScript(input, input.network);
    this.ttlMs = input.ttlMs ?? TX_TTL_MS;
    this.networkId = networkId(input.network);
    this.now =
      input.now ??
      (async () => Number((await this.provider.get("blocks/latest")).time) * 1000);
  }

  get feeBps(): number {
    return this.config.feeBps;
  }

  /** Shortest and longest a raise may run on this deployment, in ms. */
  get durations(): { min: number; max: number } {
    return durations(this.config);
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
    return paymentKeyOf(await this.walletAddress());
  }

  /** The wallet's change address. */
  async walletAddress(): Promise<string> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return changeAddress;
  }

  // ------------------------------- queries -----------------------------------

  private async scriptUtxos(): Promise<UTxO[]> {
    return this.provider.fetchAddressUTxOs(this.script.address);
  }

  private decode(utxo: UTxO) {
    if (!utxo.output.plutusData) return undefined;
    try {
      return decodeDatum(utxo.output.plutusData, this.networkId);
    } catch {
      return undefined;
    }
  }

  /** Every genuine raise: decoded, and holding its own state token. */
  async raises(): Promise<RaiseUtxo[]> {
    const found: RaiseUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = this.decode(utxo);
      if (datum?.kind !== "raise") continue;
      if (quantityOf(utxo, this.unit(stateName(datum.raise.id))) !== 1n) continue;
      found.push({ utxo, raise: datum.raise });
    }
    return found;
  }

  async raise(id: string): Promise<RaiseUtxo | undefined> {
    return (await this.raises()).find((r) => r.raise.id === id);
  }

  /** Genuine backings: of raise `id`, or of every raise. Oldest outputs first. */
  async backings(id?: string): Promise<BackingUtxo[]> {
    const found: BackingUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = this.decode(utxo);
      if (datum?.kind !== "backing") continue;
      if (id !== undefined && datum.backing.id !== id) continue;
      if (quantityOf(utxo, this.unit(backingName(datum.backing.id))) !== 1n) continue;
      found.push({ utxo, backing: datum.backing });
    }
    return found.sort(byOutRef);
  }

  async payouts(id: string): Promise<PayoutUtxo[]> {
    const found: PayoutUtxo[] = [];
    for (const utxo of await this.scriptUtxos()) {
      const datum = this.decode(utxo);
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
      const datum = this.decode(utxo);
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
    const business = paymentKeyOf(changeAddress);
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const id = raiseId(seedRef);
    const raise: Raise = {
      id,
      business,
      businessAddress: params.businessAddress ?? changeAddress,
      goal: params.goal,
      minTarget: params.minTarget ?? defaultMinTarget(params.goal, params.sharePrice),
      sharePrice: params.sharePrice,
      deadline: params.deadline,
      termsHash: params.termsHash,
      docsHash: params.docsHash,
      raised: 0n,
      status: "open",
      rounds: 0,
      owedPerShare: params.owedPerShare ?? 0n,
      paidPerShare: 0n,
    };
    if (raise.owedPerShare !== 0n && raise.owedPerShare < raise.sharePrice) {
      throw new Error("The amount owed per share must be at least the share price");
    }
    // The validator checks the deadline against both ends of the validity
    // range: at least the shortest duration after its end, at most the longest
    // after its start.
    const { min, max } = this.durations;
    const now = await this.now();
    const until = Math.min(now + this.ttlMs, params.deadline - min);
    if (until <= now) throw new Error("The deadline is too soon for this deployment");
    if (params.deadline - now > max) throw new Error("The deadline is too far away");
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
        validity({ from: now, until }),
      ],
      { payer: this.wallet },
    );
    return { built, id };
  }

  /**
   * Back an open raise with `shares` shares. The money waits in its own backing
   * UTxO until the raise is locked (then it settles into shares for the wallet)
   * or fails (then it is refunded). The wallet can take it back until the lock.
   */
  async back({ utxo, raise }: RaiseUtxo, shares: bigint): Promise<BuiltTx> {
    const backer = await this.walletAddress();
    const backing: Backing = { id: raise.id, backer, shares };
    return this.builder.build(
      [
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.back() },
          assets: { [backingName(raise.id)]: 1n },
        }),
        output({
          address: this.script.address,
          value: {
            lovelace: shares * raise.sharePrice + BACKING_DEPOSIT,
            [this.unit(backingName(raise.id))]: 1n,
          },
          datum: { type: "inline", data: backingDatum(backing) },
          label: "backing",
        }),
        referenceInput({ utxo, label: "raise" }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        await this.beforeDeadline(raise.deadline),
      ],
      { payer: this.wallet },
    );
  }

  /** The backer takes back their backing while the raise is still open. */
  async cancelBacking({ utxo, backing }: BackingUtxo, raise: RaiseUtxo): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.cancelBacking() } }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: { [backingName(backing.id)]: -1n },
        }),
        referenceInput({ utxo: raise.utxo, label: "raise" }),
        guard.pubKey({ keyHash: paymentKeyOf(backing.backer) }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * Lock an open raise before its deadline, showing backings that reach its
   * minimum target. Anyone can; the relayer normally does. Uses the largest
   * backings first, so as few as possible are referenced.
   */
  async lock({ utxo, raise }: RaiseUtxo, backings: BackingUtxo[]): Promise<BuiltTx> {
    const shown: BackingUtxo[] = [];
    let total = 0n;
    for (const b of [...backings].sort((x, y) => Number(y.backing.shares - x.backing.shares))) {
      if (total >= raise.minTarget) break;
      shown.push(b);
      total += b.backing.shares * raise.sharePrice;
    }
    if (total < raise.minTarget) throw new Error("The backings do not reach the minimum target");
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.lock() } }),
        this.raiseOutput({ ...raise, status: "funded" }, lovelaceOf(utxo)),
        ...shown.map((b) => referenceInput({ utxo: b.utxo, label: "backing" })),
        await this.beforeDeadline(raise.deadline),
      ],
      { payer: this.wallet },
    );
  }

  /** The business cancels an open raise; its backings are then refunded. */
  async cancel({ utxo, raise }: RaiseUtxo): Promise<BuiltTx> {
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.cancel() } }),
        this.raiseOutput({ ...raise, status: "cancelled" }, lovelaceOf(utxo)),
        guard.pubKey({ keyHash: raise.business }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * Settle backings of a locked raise (at most BATCH_SIZE): each backer gets
   * their shares and deposit back, the business the money minus the protocol
   * fee and the relay fee, which stays with whoever builds this (the wallet).
   */
  async settle({ utxo, raise }: RaiseUtxo, backings: BackingUtxo[]): Promise<BuiltTx> {
    const batch = [...backings].sort(byOutRef).slice(0, BATCH_SIZE);
    if (batch.length === 0) throw new Error("No backings to settle");
    const shares = batch.reduce((n, b) => n + b.backing.shares, 0n);
    const amount = shares * raise.sharePrice;
    const { fee, business } = settlementFees(amount, this.config.feeBps);
    const round = raise.rounds;
    const share = this.unit(shareName(raise.id, round));
    const parts: TxPart[] = [
      spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.settle() } }),
      ...batch.map((b) =>
        spend.plutus({ utxo: b.utxo, script: this.plutus, redeemer: { data: action.settle() } }),
      ),
      mint.plutus({
        script: this.plutus,
        redeemer: { data: mintAction.delegate() },
        assets: { [shareName(raise.id, round)]: shares, [backingName(raise.id)]: -BigInt(batch.length) },
      }),
      // Output order is checked: the raise, then each backer in input order.
      this.raiseOutput({ ...raise, raised: raise.raised + amount }, lovelaceOf(utxo)),
      ...batch.map((b) =>
        output({
          address: b.backing.backer,
          value: {
            lovelace: lovelaceOf(b.utxo) - b.backing.shares * raise.sharePrice,
            [share]: b.backing.shares,
          },
          label: "shares",
        }),
      ),
      output({
        address: raise.businessAddress,
        value: { lovelace: business > MIN_FEE_OUTPUT ? business : MIN_FEE_OUTPUT },
        label: "business",
      }),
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

  /**
   * Refund backings (at most BATCH_SIZE) of a cancelled raise, or of an open one
   * past its deadline, in full to each backer. Anyone can; no fee.
   */
  async refund({ utxo, raise }: RaiseUtxo, backings: BackingUtxo[]): Promise<BuiltTx> {
    const batch = [...backings].sort(byOutRef).slice(0, BATCH_SIZE);
    if (batch.length === 0) throw new Error("No backings to refund");
    const parts: TxPart[] = [
      spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.refund() } }),
      ...batch.map((b) =>
        spend.plutus({ utxo: b.utxo, script: this.plutus, redeemer: { data: action.refund() } }),
      ),
      mint.plutus({
        script: this.plutus,
        redeemer: { data: mintAction.delegate() },
        assets: { [backingName(raise.id)]: -BigInt(batch.length) },
      }),
      this.raiseOutput(raise, lovelaceOf(utxo)),
      ...batch.map((b) =>
        output({ address: b.backing.backer, value: { lovelace: lovelaceOf(b.utxo) }, label: "refund" }),
      ),
    ];
    if (raise.status === "open") parts.push(validity({ from: raise.deadline + 1 }));
    return this.builder.build(parts, { payer: this.wallet });
  }

  /** The business deposits a payout of `perShare` lovelace for every issued share. */
  async deposit({ utxo, raise }: RaiseUtxo, perShare: bigint): Promise<BuiltTx> {
    const round = raise.rounds;
    const totalShares = raise.raised / raise.sharePrice;
    if (raise.status !== "funded") throw new Error("Only a locked (funded) raise takes payouts");
    if (totalShares === 0n) throw new Error("No shares have been issued yet: settle the backings first");
    if (perShare <= 0n) throw new Error("The payout must be more than 0 per share");
    // A backing settled after this deposit gets shares of the next round, so it would
    // never receive this payment, while the raise would still count it as paid per share.
    // The contract cannot see unsettled backings; refuse here until they have settled.
    const waiting = await this.backings(raise.id);
    if (waiting.length > 0) {
      throw new Error(
        `${waiting.length} backing(s) of this raise are still waiting to settle; settle them before depositing`,
      );
    }
    const left = remainingPerShare(raise);
    if (left !== null && perShare > left) {
      throw new Error(`Only ${left} lovelace per share is left to pay on this raise`);
    }
    return this.builder.build(
      [
        spend.plutus({ utxo, script: this.plutus, redeemer: { data: action.deposit(perShare) } }),
        mint.plutus({
          script: this.plutus,
          redeemer: { data: mintAction.delegate() },
          assets: { [payoutName(raise.id, round)]: 1n },
        }),
        this.raiseOutput(
          { ...raise, rounds: round + 1, paidPerShare: raise.paidPerShare + perShare },
          lovelaceOf(utxo),
        ),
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
