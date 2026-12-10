import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

// Plutus data for Cenote's datums and redeemers, mirroring
// ../on-chain/lib/cenote/types.ak constructor for constructor. Pure: safe in a
// browser. See spec/cenote.md §3 and §4.

export type Status = "open" | "funded" | "cancelled";

export type Raise = {
  id: string;
  business: string;
  /** Bech32 address paid on settlement (minus the protocol and relay fees). */
  businessAddress: string;
  /** Lovelace sought; also the cap. */
  goal: bigint;
  /** Lovelace that must be backed before the deadline for the raise to lock. */
  minTarget: bigint;
  sharePrice: bigint;
  deadline: number;
  termsHash: string;
  docsHash: string;
  raised: bigint;
  status: Status;
  rounds: number;
  /** Lovelace owed per share in total (loan or capped revenue share); 0 = no total set. */
  owedPerShare: bigint;
  /** Lovelace deposited per share so far, over all rounds. */
  paidPerShare: bigint;
};

export type Payout = { id: string; round: number; perShare: bigint };

/** One backer's backing of a raise, held in its own UTxO. */
export type Backing = { id: string; backer: string; shares: bigint };

export type Agreement = {
  id: string;
  backer: string;
  backerKey: string;
  termsHash: string;
  sealedKey: string | null;
};

export type CenoteDatum =
  | { kind: "raise"; raise: Raise }
  | { kind: "payout"; payout: Payout }
  | { kind: "agreement"; agreement: Agreement }
  | { kind: "backing"; backing: Backing };

export type OutRef = { txHash: string; outputIndex: number };

// ------------------------------- identifiers ---------------------------------

const hex = (byte: number) => byte.toString(16).padStart(2, "0");
const round2 = (round: number) => {
  if (!Number.isInteger(round) || round < 0 || round > 0xffff) {
    throw new Error(`round out of range: ${round}`);
  }
  return round.toString(16).padStart(4, "0");
};

/** OutputReference as Plutus data: `Constr 0 [tx id, index]`. */
export const outRefData = (ref: OutRef): Data => mConStr0([ref.txHash, ref.outputIndex]);

/** A raise's id: blake2b-224 of the CBOR of the seed output reference. */
export function raiseId(seed: OutRef): string {
  const cbor = serializeData(outRefData(seed), "Mesh");
  return bytesToHex(blake2b(hexToBytes(cbor), { dkLen: 28 }));
}

export const stateName = (id: string) => hex(0x53) + id;
export const shareName = (id: string, round: number) => hex(0x48) + id + round2(round);
export const payoutName = (id: string, round: number) => hex(0x50) + id + round2(round);
export const agreementName = (id: string) => hex(0x41) + id;
export const backingName = (id: string) => hex(0x42) + id;

// --------------------------------- datums ------------------------------------

const statusIndex: Record<Status, number> = { open: 0, funded: 1, cancelled: 2 };
const statusByIndex: Status[] = ["open", "funded", "cancelled"];

export function raiseDatum(r: Raise): Data {
  return mConStr0([
    mConStr0([
      r.id,
      r.business,
      addressData(r.businessAddress),
      r.goal,
      r.minTarget,
      r.sharePrice,
      r.deadline,
      r.termsHash,
      r.docsHash,
      r.raised,
      mConStr(statusIndex[r.status], []),
      r.rounds,
      r.owedPerShare,
      r.paidPerShare,
    ]),
  ]);
}

export function backingDatum(b: Backing): Data {
  return mConStr(3, [mConStr0([b.id, addressData(b.backer), b.shares])]);
}

export function payoutDatum(p: Payout): Data {
  return mConStr1([mConStr0([p.id, p.round, p.perShare])]);
}

export function agreementDatum(a: Agreement): Data {
  return mConStr(2, [
    mConStr0([
      a.id,
      a.backer,
      a.backerKey,
      a.termsHash,
      a.sealedKey === null ? mConStr1([]) : mConStr0([a.sealedKey]),
    ]),
  ]);
}

type Json = {
  constructor?: number | bigint;
  fields?: Json[];
  int?: number | bigint;
  bytes?: string;
};

function constr(value: Json | undefined, arity?: number): Json[] {
  const index = value?.constructor;
  if (typeof index !== "number" && typeof index !== "bigint") {
    throw new Error("expected a constructor");
  }
  const fields = value?.fields ?? [];
  if (arity !== undefined && fields.length !== arity) throw new Error("wrong arity");
  return fields;
}
const indexOf = (value: Json | undefined) => Number(value?.constructor);
function int(value: Json | undefined): bigint {
  if (value?.int === undefined) throw new Error("expected an integer");
  return BigInt(value.int);
}
function bytes(value: Json | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("expected bytes");
  return value.bytes;
}

/**
 * Decode a Cenote inline datum (CBOR hex). Throws if it is not one. Addresses
 * in it come back as bech32 for `network` (0 testnet, 1 mainnet).
 */
export function decodeDatum(cbor: string, network: 0 | 1 = 0): CenoteDatum {
  const json = deserializeDatum<Json>(cbor);
  const [inner] = constr(json, 1);
  switch (indexOf(json)) {
    case 0: {
      const f = constr(inner, 14);
      const status = statusByIndex[indexOf(f[10])];
      if (status === undefined) throw new Error("bad status");
      return {
        kind: "raise",
        raise: {
          id: bytes(f[0]),
          business: bytes(f[1]),
          businessAddress: addressFromData(f[2], network),
          goal: int(f[3]),
          minTarget: int(f[4]),
          sharePrice: int(f[5]),
          deadline: Number(int(f[6])),
          termsHash: bytes(f[7]),
          docsHash: bytes(f[8]),
          raised: int(f[9]),
          status,
          rounds: Number(int(f[11])),
          owedPerShare: int(f[12]),
          paidPerShare: int(f[13]),
        },
      };
    }
    case 1: {
      const f = constr(inner, 3);
      return {
        kind: "payout",
        payout: { id: bytes(f[0]), round: Number(int(f[1])), perShare: int(f[2]) },
      };
    }
    case 2: {
      const f = constr(inner, 5);
      const sealed = indexOf(f[4]) === 0 ? bytes(constr(f[4], 1)[0]) : null;
      return {
        kind: "agreement",
        agreement: {
          id: bytes(f[0]),
          backer: bytes(f[1]),
          backerKey: bytes(f[2]),
          termsHash: bytes(f[3]),
          sealedKey: sealed,
        },
      };
    }
    case 3: {
      const f = constr(inner, 3);
      return {
        kind: "backing",
        backing: { id: bytes(f[0]), backer: addressFromData(f[1], network), shares: int(f[2]) },
      };
    }
    default:
      throw new Error("not a Cenote datum");
  }
}

// -------------------------------- redeemers ----------------------------------

export const action = {
  lock: () => mConStr(0, []),
  cancel: () => mConStr(1, []),
  settle: () => mConStr(2, []),
  refund: () => mConStr(3, []),
  cancelBacking: () => mConStr(4, []),
  deposit: (perShare: bigint) => mConStr(5, [perShare]),
  claim: (shares: bigint) => mConStr(6, [shares]),
  approve: (sealedKey: string) => mConStr(7, [sealedKey]),
  closeAgreement: () => mConStr(8, []),
};

export const mintAction = {
  createRaise: (seed: OutRef) => mConStr(0, [outRefData(seed)]),
  back: () => mConStr(1, []),
  signAgreement: () => mConStr(2, []),
  delegate: () => mConStr(3, []),
};

// --------------------------------- address -----------------------------------

/**
 * A key-payment address as Plutus `Address` data (the fee address parameter,
 * a raise's business address, a backing's backer):
 * `Constr 0 [VerificationKey(pkh), Option<Inline(stake credential)>]`.
 */
export function addressData(bech32: string): Data {
  const { pubKeyHash, stakeCredentialHash, stakeScriptCredentialHash } =
    deserializeAddress(bech32);
  if (!pubKeyHash) throw new Error("the address must have a payment key");
  const stake = stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([stakeCredentialHash])])])
    : stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([stakeScriptCredentialHash])])])
      : mConStr1([]);
  return mConStr0([mConStr0([pubKeyHash]), stake]);
}

/** The bech32 address of Plutus `Address` data (as JSON), for `network`. */
function addressFromData(value: Json | undefined, network: 0 | 1): string {
  // serializeAddressObj takes the same constructor/fields JSON shape.
  return serializeAddressObj(value as Parameters<typeof serializeAddressObj>[0], network);
}

/** The payment key hash of a key address. */
export function paymentKeyOf(bech32: string): string {
  const { pubKeyHash } = deserializeAddress(bech32);
  if (!pubKeyHash) throw new Error("the address must have a payment key");
  return pubKeyHash;
}
