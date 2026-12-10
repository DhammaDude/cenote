// The Cenote relayer's decisions and one pass over the chain. Ported pattern
// from Hearth's relayer (Anarchologic Labs, relayer/src/index.ts and v10.ts):
// poll the script address, lock raises that reached their target, settle
// locked raises in batches, refund failed or cancelled ones for free. Rewritten
// for Cenote's contract and MeshJS; no Hearth code is copied.
//
// Stateless: every pass reads the chain afresh, and every action is one the
// validator allows anyone to take, so a restart, a second relayer or a user
// doing the same thing by hand can never double-spend anything.

import type { BuiltTx } from "@meshsdk/core";

import type { Raise } from "./codec.js";
import { backedOf, type BackingUtxo, type CenoteContract, type RaiseUtxo } from "./contract.js";

export type RelayerOptions = {
  /**
   * Lock a raise that reached its minimum (but not its goal) only within this
   * long of its deadline, so it keeps taking backings until then. Default 1 hour.
   */
  lockLeadMs: number;
  /** Refund a raise that missed its deadline this long after it. Default 24 hours. */
  refundDelayMs: number;
};

export const DEFAULT_RELAYER_OPTIONS: RelayerOptions = {
  lockLeadMs: 60 * 60_000,
  refundDelayMs: 24 * 60 * 60_000,
};

export type RelayerAction =
  | { kind: "lock"; raise: RaiseUtxo; backings: BackingUtxo[]; why: string }
  | { kind: "settle"; raise: RaiseUtxo; backings: BackingUtxo[] }
  | { kind: "refund"; raise: RaiseUtxo; backings: BackingUtxo[]; why: string };

/**
 * What to do now, given every raise and backing on chain. Pure. At most one
 * action per raise per pass: each spends the raise, so the next one waits for
 * the next pass and sees the result.
 */
export function planActions(
  raises: RaiseUtxo[],
  backings: BackingUtxo[],
  now: number,
  options: RelayerOptions = DEFAULT_RELAYER_OPTIONS,
): RelayerAction[] {
  const actions: RelayerAction[] = [];
  for (const raise of raises) {
    const r: Raise = raise.raise;
    const own = backings.filter((b) => b.backing.id === r.id);
    const backed = backedOf(own, r.sharePrice);
    if (r.status === "funded") {
      if (own.length > 0) actions.push({ kind: "settle", raise, backings: own });
    } else if (r.status === "cancelled") {
      if (own.length > 0) {
        actions.push({ kind: "refund", raise, backings: own, why: "cancelled by the business" });
      }
    } else if (now < r.deadline) {
      if (backed >= r.goal) {
        actions.push({ kind: "lock", raise, backings: own, why: "goal reached" });
      } else if (backed >= r.minTarget && r.deadline - now <= options.lockLeadMs) {
        actions.push({ kind: "lock", raise, backings: own, why: "minimum reached, deadline near" });
      }
    } else if (now > r.deadline + options.refundDelayMs && own.length > 0) {
      actions.push({ kind: "refund", raise, backings: own, why: "missed its deadline" });
    }
  }
  return actions;
}

export type RelayerLog = (line: string) => void;

/**
 * One pass: read the chain, then take each planned action. A failed action is
 * logged and left for the next pass; it never stops the others.
 */
export async function relayOnce(
  contract: CenoteContract,
  submit: (built: BuiltTx) => Promise<string>,
  now: number,
  log: RelayerLog = console.log,
  options: RelayerOptions = DEFAULT_RELAYER_OPTIONS,
): Promise<{ done: number; failed: number }> {
  const [raises, backings] = await Promise.all([contract.raises(), contract.backings()]);
  const actions = planActions(raises, backings, now, options);
  let done = 0;
  let failed = 0;
  for (const action of actions) {
    const id = action.raise.raise.id.slice(0, 12);
    try {
      let built: BuiltTx;
      if (action.kind === "lock") built = await contract.lock(action.raise, action.backings);
      else if (action.kind === "settle") built = await contract.settle(action.raise, action.backings);
      else built = await contract.refund(action.raise, action.backings);
      const txHash = await submit(built);
      const why = action.kind === "settle" ? "" : ` (${action.why})`;
      log(`[relayer] ${action.kind} ${id}${why}: ${txHash}`);
      done++;
    } catch (err) {
      log(`[relayer] ${action.kind} ${id} failed, will retry: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  return { done, failed };
}
