import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { Raise, Status } from "./codec.js";
import type { BackingUtxo, RaiseUtxo } from "./contract.js";
import { planActions } from "./relayer.js";

// Offline: which action the relayer takes for each state of a raise.

const ADA = 1_000_000n;
const HOUR = 3_600_000;
const DEADLINE = 1_900_000_000_000;
const BACKER = "addr_test1vpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0c7e4cxr";

let n = 0;
const utxo = (): UTxO =>
  ({
    input: { txHash: (n++).toString(16).padStart(64, "0"), outputIndex: 0 },
    output: { address: "", amount: [] },
  }) as UTxO;

function raise(id: string, status: Status): RaiseUtxo {
  const r: Raise = {
    id,
    business: "b0".repeat(28),
    businessAddress: BACKER,
    goal: 100n * ADA,
    minTarget: 70n * ADA,
    sharePrice: 10n * ADA,
    deadline: DEADLINE,
    termsHash: "11".repeat(32),
    docsHash: "22".repeat(32),
    raised: 0n,
    status,
    rounds: 0,
    owedPerShare: 0n,
    paidPerShare: 0n,
  };
  return { utxo: utxo(), raise: r };
}

const backing = (id: string, shares: bigint): BackingUtxo => ({
  utxo: utxo(),
  backing: { id, backer: BACKER, shares },
});

const kinds = (r: RaiseUtxo, b: BackingUtxo[], now: number) =>
  planActions([r], b, now).map((a) => a.kind);

describe("relayer plan", () => {
  it("leaves an open raise below its minimum alone", () => {
    expect(kinds(raise("a", "open"), [backing("a", 6n)], DEADLINE - HOUR / 2)).toEqual([]);
  });

  it("locks as soon as the goal is backed", () => {
    expect(kinds(raise("a", "open"), [backing("a", 6n), backing("a", 4n)], DEADLINE - 20 * HOUR)).toEqual(["lock"]);
  });

  it("waits to lock at the minimum until the deadline is near", () => {
    const b = [backing("a", 7n)];
    expect(kinds(raise("a", "open"), b, DEADLINE - 2 * HOUR)).toEqual([]);
    expect(kinds(raise("a", "open"), b, DEADLINE - HOUR / 2)).toEqual(["lock"]);
  });

  it("settles a locked raise's backings", () => {
    expect(kinds(raise("a", "funded"), [backing("a", 7n)], DEADLINE + HOUR)).toEqual(["settle"]);
    expect(kinds(raise("a", "funded"), [], DEADLINE + HOUR)).toEqual([]);
  });

  it("refunds a cancelled raise straight away", () => {
    expect(kinds(raise("a", "cancelled"), [backing("a", 1n)], DEADLINE - 20 * HOUR)).toEqual(["refund"]);
  });

  it("refunds a missed raise 24 hours after its deadline", () => {
    const b = [backing("a", 7n)];
    expect(kinds(raise("a", "open"), b, DEADLINE + 23 * HOUR)).toEqual([]);
    expect(kinds(raise("a", "open"), b, DEADLINE + 25 * HOUR)).toEqual(["refund"]);
  });

  it("only counts a raise's own backings", () => {
    const actions = planActions(
      [raise("a", "open"), raise("b", "funded")],
      [backing("b", 10n), backing("a", 1n)],
      DEADLINE - 20 * HOUR,
    );
    expect(actions.map((a) => [a.kind, a.raise.raise.id, a.backings.length])).toEqual([["settle", "b", 1]]);
  });
});
