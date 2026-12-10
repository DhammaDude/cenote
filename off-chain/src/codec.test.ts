import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  agreementDatum,
  agreementName,
  backingDatum,
  backingName,
  decodeDatum,
  payoutDatum,
  payoutName,
  type Raise,
  raiseDatum,
  raiseId,
  shareName,
  stateName,
} from "./codec.js";
import {
  cenoteScript,
  defaultMinTarget,
  hasBundledBlueprint,
  settlementFees,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

// Offline: encoding, ids and script derivation are pure.

const SEED = { txHash: "00".repeat(32), outputIndex: 3 };
const ID = raiseId(SEED);

const KEY_ADDRESS =
  "addr_test1qpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0uafhxhu32dys6pvn6wlw8dav6cmp4pmtv7cc3yel9uu0nq93swx9";
const ENTERPRISE = "addr_test1vpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0c7e4cxr";

const RAISE: Raise = {
  id: ID,
  business: "b0".repeat(28),
  businessAddress: KEY_ADDRESS,
  goal: 100_000_000n,
  minTarget: 70_000_000n,
  sharePrice: 10_000_000n,
  deadline: 1_900_000_000_000,
  termsHash: "11".repeat(32),
  docsHash: "22".repeat(32),
  raised: 30_000_000n,
  status: "open",
  rounds: 0,
  owedPerShare: 0n,
  paidPerShare: 0n,
};

const cbor = (data: Parameters<typeof serializeData>[0]) => serializeData(data, "Mesh");

describe("Cenote codec", () => {
  it("derives the same raise id as the validator", () => {
    // Pinned by the on-chain test `raise_id_matches_off_chain`.
    expect(ID).toBe("6ae42682e2dbea829ac74c5e6edb1a85a0aecda4a8c643b83b1851b0");
  });

  it("builds tagged token names within the 32-byte limit", () => {
    expect(stateName(ID)).toBe(`53${ID}`);
    expect(agreementName(ID)).toBe(`41${ID}`);
    expect(backingName(ID)).toBe(`42${ID}`);
    expect(shareName(ID, 0)).toBe(`48${ID}0000`);
    expect(shareName(ID, 258)).toBe(`48${ID}0102`);
    expect(payoutName(ID, 1)).toBe(`50${ID}0001`);
    expect(shareName(ID, 65535).length / 2).toBe(31);
    expect(() => shareName(ID, 65536)).toThrow();
  });

  it.each(["open", "funded", "cancelled"] as const)("round-trips a %s raise", (status) => {
    const raise = { ...RAISE, status, rounds: 2, owedPerShare: 12_000_000n, paidPerShare: 3_000_000n };
    expect(decodeDatum(cbor(raiseDatum(raise)))).toEqual({ kind: "raise", raise });
  });

  it("round-trips a raise paying an address without a stake part", () => {
    const raise = { ...RAISE, businessAddress: ENTERPRISE };
    expect(decodeDatum(cbor(raiseDatum(raise)))).toEqual({ kind: "raise", raise });
  });

  it.each([KEY_ADDRESS, ENTERPRISE])("round-trips a backing (%s)", (backer) => {
    const backing = { id: ID, backer, shares: 7n };
    expect(decodeDatum(cbor(backingDatum(backing)))).toEqual({ kind: "backing", backing });
  });

  it("refuses a script address for a backer", () => {
    const script = "addr_test1wpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0ch3fc3r";
    expect(() => backingDatum({ id: ID, backer: script, shares: 1n })).toThrow();
  });

  it("round-trips a payout", () => {
    const payout = { id: ID, round: 4, perShare: 250_000n };
    expect(decodeDatum(cbor(payoutDatum(payout)))).toEqual({ kind: "payout", payout });
  });

  it.each([null, "ab".repeat(104)])("round-trips an agreement (sealed %s)", (sealedKey) => {
    const agreement = {
      id: ID,
      backer: "ba".repeat(28),
      backerKey: "33".repeat(32),
      termsHash: "11".repeat(32),
      sealedKey,
    };
    expect(decodeDatum(cbor(agreementDatum(agreement)))).toEqual({
      kind: "agreement",
      agreement,
    });
  });

  it("rejects data that is not a Cenote datum", () => {
    expect(() => decodeDatum(cbor({ alternative: 7, fields: [] }))).toThrow();
  });
});

describe("Cenote script", () => {
  const settings = settingsRefFor(
    { seedUtxo: SEED, authKeyHash: "00".repeat(28), applyDelay: 0 },
    0,
  );
  const feeAddress = KEY_ADDRESS;

  it.runIf(hasBundledBlueprint())("derives one policy and address per deployment", () => {
    const a = cenoteScript({ settings, feeBps: 100, feeAddress }, "preprod");
    const b = cenoteScript({ settings, feeBps: 200, feeAddress }, "preprod");
    expect(a.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(a.address.startsWith("addr_test1w")).toBe(true);
    expect(b.policyId).not.toBe(a.policyId);
  });

  it.runIf(hasBundledBlueprint())("bakes the deadline limits into the script", () => {
    const a = cenoteScript({ settings, feeBps: 300, feeAddress }, "preprod");
    const b = cenoteScript({ settings, feeBps: 300, feeAddress, minDurationMs: 60_000 }, "preprod");
    expect(b.policyId).not.toBe(a.policyId);
    expect(() =>
      cenoteScript({ settings, feeBps: 300, feeAddress, minDurationMs: 10, maxDurationMs: 5 }, "preprod"),
    ).toThrow();
  });

  it("works out settlement fees with the relay floor", () => {
    // 30 ADA: 3% is 0.9 ADA; 0.25% is under the 1 ADA floor.
    expect(settlementFees(30_000_000n, 300)).toEqual({
      fee: 900_000n,
      relay: 1_000_000n,
      business: 28_100_000n,
    });
    // 350,000 ADA: 10,500 ADA fee and 875 ADA relay.
    expect(settlementFees(350_000_000_000n, 300)).toEqual({
      fee: 10_500_000_000n,
      relay: 875_000_000n,
      business: 338_625_000_000n,
    });
  });

  it("defaults the minimum target to 75% in whole shares", () => {
    expect(defaultMinTarget(100_000_000n, 10_000_000n)).toBe(70_000_000n);
    expect(defaultMinTarget(30_000_000n, 10_000_000n)).toBe(20_000_000n);
    expect(defaultMinTarget(10_000_000n, 10_000_000n)).toBe(10_000_000n);
  });

  it.runIf(hasBundledBlueprint())("refuses an out-of-range fee", () => {
    expect(() => cenoteScript({ settings, feeBps: 1001, feeAddress }, "preprod")).toThrow();
    expect(() => cenoteScript({ settings, feeBps: -1, feeAddress }, "preprod")).toThrow();
  });
});
