/**
 * Deal types a raise can offer, and the arithmetic behind them.
 *
 * Every amount here is lovelace per share. The contract enforces only the total a
 * raise owes per share (`owed_per_share`): deposits can never take the paid total
 * past it, and the raise counts as repaid once they reach it. The schedule, the
 * rate and the revenue percentage are promises in the terms; the app compares
 * deposits seen on chain against them and shows whether a raise is on schedule.
 */

export type Frequency = "monthly" | "quarterly" | "semiannual" | "annual";

/** How a loan is paid back. */
export type Repayment = "instalments" | "interest_only" | "single";

export type RevenueDeal = {
  kind: "revenue";
  /** Percent of revenue paid out to share holders. */
  revenueSharePct: number;
  frequency: Frequency;
  /** Payouts stop once each share has received this multiple of its price; null: no cap. */
  capMultiple: number | null;
};

export type LoanDeal = {
  kind: "loan";
  repayment: Repayment;
  /** Simple annual rate, percent. 0 is allowed (an interest-free loan). */
  annualRatePct: number;
  termMonths: number;
  /** How often payments fall due (ignored for a single payment at the end). */
  frequency: Frequency;
};

export type Deal = RevenueDeal | LoanDeal;

/** One scheduled payment: due this many months after the schedule starts. */
export type Payment = { month: number; amount: bigint };

const MONTHS: Record<Frequency, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };

export const FREQUENCY_LABEL: Record<Frequency, string> = {
  monthly: "monthly",
  quarterly: "quarterly",
  semiannual: "every six months",
  annual: "yearly",
};

export const REPAYMENT_LABEL: Record<Repayment, string> = {
  instalments: "equal instalments",
  interest_only: "interest only, principal at the end",
  single: "one payment at the end",
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Rates are carried as parts per billion so the arithmetic stays in whole lovelace. */
const PPB = 1_000_000_000n;
const ppb = (pct: number) => BigInt(Math.round(pct * 10_000_000));

/** Why a deal cannot be used, or null when it is complete and consistent. */
export function dealProblem(deal: Deal): string | null {
  // Terms are JSON anyone can publish: check the shape, not only the numbers.
  if (typeof deal !== "object" || deal === null) return "The deal is malformed";
  if (deal.kind !== "revenue" && deal.kind !== "loan") return "Unknown deal type";
  if (typeof deal.frequency !== "string" || !Object.hasOwn(MONTHS, deal.frequency)) {
    return "Unknown payment frequency";
  }
  if (deal.kind === "loan" && (typeof deal.repayment !== "string" || !Object.hasOwn(REPAYMENT_LABEL, deal.repayment))) {
    return "Unknown repayment type";
  }
  if (deal.kind === "revenue") {
    if (!Number.isFinite(deal.revenueSharePct) || deal.revenueSharePct <= 0 || deal.revenueSharePct > 100) {
      return "The revenue share must be more than 0% and at most 100%";
    }
    if (deal.capMultiple !== null && (!Number.isFinite(deal.capMultiple) || deal.capMultiple < 1 || deal.capMultiple > 100)) {
      return "The cap must be between 1 and 100 times the share price";
    }
    return null;
  }
  if (!Number.isFinite(deal.annualRatePct) || deal.annualRatePct < 0 || deal.annualRatePct > 100) {
    return "The interest rate must be between 0% and 100% a year";
  }
  if (!Number.isInteger(deal.termMonths) || deal.termMonths < 1 || deal.termMonths > 360) {
    return "The term must be a whole number of months, 1 to 360";
  }
  if (deal.repayment !== "single" && deal.termMonths % MONTHS[deal.frequency] !== 0) {
    return `The term must be a whole number of ${FREQUENCY_LABEL[deal.frequency]} periods`;
  }
  return null;
}

/**
 * A loan's payments per share. Interest is simple, at the annual rate divided
 * evenly over the periods; amounts are rounded up to the next lovelace so a
 * share is never paid less than the terms say.
 */
export function loanSchedule(principal: bigint, deal: LoanDeal): Payment[] {
  const rate = ppb(deal.annualRatePct); // annual, in parts per billion
  if (deal.repayment === "single") {
    const interest = ceilDiv(principal * rate * BigInt(deal.termMonths), PPB * 12n);
    return [{ month: deal.termMonths, amount: principal + interest }];
  }
  const step = MONTHS[deal.frequency];
  const periods = deal.termMonths / step;
  const perYear = BigInt(12 / step);
  const interestOn = (balance: bigint) => ceilDiv(balance * rate, PPB * perYear);
  const payments: Payment[] = [];
  if (deal.repayment === "interest_only") {
    for (let i = 1; i <= periods; i++) {
      const interest = interestOn(principal);
      payments.push({ month: i * step, amount: i === periods ? interest + principal : interest });
    }
    return payments;
  }
  // Equal instalments (an annuity); the last one settles whatever rounding left.
  const r = deal.annualRatePct / 100 / Number(perYear);
  const level =
    r === 0 ? Number(principal) / periods : (Number(principal) * r) / (1 - Math.pow(1 + r, -periods));
  const instalment = BigInt(Math.ceil(level));
  let balance = principal;
  for (let i = 1; i <= periods; i++) {
    const interest = interestOn(balance);
    const amount = i === periods || instalment >= balance + interest ? balance + interest : instalment;
    payments.push({ month: i * step, amount });
    balance = balance + interest - amount;
    if (balance <= 0n) break;
  }
  return payments;
}

/** The total each share is owed under the deal, as the contract records it; 0n means no total. */
export function owedPerShare(price: bigint, deal: Deal): bigint {
  if (deal.kind === "revenue") {
    if (deal.capMultiple === null) return 0n;
    return ceilDiv(price * ppb(deal.capMultiple * 100), PPB);
  }
  return loanSchedule(price, deal).reduce((n, p) => n + p.amount, 0n);
}

/** `months` calendar months after `start` (POSIX ms), in UTC. */
export function addMonths(start: number, months: number): number {
  const d = new Date(start);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

export type Standing =
  | { state: "repaid" }
  | { state: "on_schedule"; next: { due: number; amount: bigint } | null }
  | { state: "behind"; overdue: bigint; since: number }
  | { state: "open_ended" };

/**
 * Where a loan stands against its schedule, from deposits seen on chain.
 * The schedule is counted from `start` (the raise's deadline).
 */
export function standing(
  schedule: Payment[],
  start: number,
  paidPerShare: bigint,
  owed: bigint,
  now: number,
): Standing {
  if (owed > 0n && paidPerShare >= owed) return { state: "repaid" };
  let due = 0n;
  let firstMissed: number | null = null;
  for (const p of schedule) {
    const at = addMonths(start, p.month);
    if (at > now) break;
    due += p.amount;
    if (firstMissed === null && due > paidPerShare) firstMissed = at;
  }
  if (paidPerShare < due) return { state: "behind", overdue: due - paidPerShare, since: firstMissed ?? start };
  // The next payment: the first one whose running total is not yet covered.
  let running = 0n;
  for (const p of schedule) {
    running += p.amount;
    if (running > paidPerShare) {
      return { state: "on_schedule", next: { due: addMonths(start, p.month), amount: running - paidPerShare } };
    }
  }
  return { state: "on_schedule", next: null };
}

/** A short description of the deal, for cards and headings. */
export function dealSummary(deal: Deal): string {
  if (deal.kind === "revenue") {
    const cap = deal.capMultiple === null ? "no cap" : `capped at ${deal.capMultiple}x the share price`;
    return `${deal.revenueSharePct}% of revenue, ${FREQUENCY_LABEL[deal.frequency]}, ${cap}`;
  }
  const term = `${deal.termMonths} month${deal.termMonths === 1 ? "" : "s"}`;
  const how =
    deal.repayment === "single" ? "one payment at the end" : `${FREQUENCY_LABEL[deal.frequency]}, ${REPAYMENT_LABEL[deal.repayment]}`;
  return `Loan at ${deal.annualRatePct}% a year, ${term}, ${how}`;
}

/** The deal type's name, for a badge or a stat label. */
export function dealKind(deal: Deal): string {
  if (deal.kind === "revenue") return deal.capMultiple === null ? "Revenue share" : "Revenue share, capped";
  return deal.repayment === "instalments" ? "Instalment loan" : deal.repayment === "interest_only" ? "Interest-only loan" : "Single-payment loan";
}
