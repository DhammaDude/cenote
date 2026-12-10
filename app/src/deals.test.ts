import { describe, expect, it } from "vitest";
import { addMonths, dealProblem, type LoanDeal, loanSchedule, owedPerShare, standing } from "./deals";

const ADA = 1_000_000n;
const loan = (o: Partial<LoanDeal>): LoanDeal => ({
  kind: "loan",
  repayment: "instalments",
  annualRatePct: 12,
  termMonths: 12,
  frequency: "monthly",
  ...o,
});
const sum = (xs: { amount: bigint }[]) => xs.reduce((n, x) => n + x.amount, 0n);

describe("loan schedules", () => {
  it("single payment: principal plus simple interest at the end", () => {
    const s = loanSchedule(100n * ADA, loan({ repayment: "single", annualRatePct: 10, termMonths: 18 }));
    expect(s).toEqual([{ month: 18, amount: 115n * ADA }]);
  });

  it("interest only: interest each period, principal with the last", () => {
    const s = loanSchedule(100n * ADA, loan({ repayment: "interest_only", frequency: "quarterly" }));
    expect(s.map((p) => p.month)).toEqual([3, 6, 9, 12]);
    expect(s.slice(0, 3).every((p) => p.amount === 3n * ADA)).toBe(true);
    expect(s[3]!.amount).toBe(103n * ADA);
  });

  it("instalments: level payments that clear the balance exactly", () => {
    const s = loanSchedule(1000n * ADA, loan({}));
    expect(s).toHaveLength(12);
    // 12% a year, monthly, over a year: about 88.85 ADA a month.
    expect(Number(s[0]!.amount) / 1e6).toBeCloseTo(88.85, 1);
    const total = sum(s);
    expect(total > 1000n * ADA).toBe(true);
    expect(Number(total) / 1e6).toBeCloseTo(1066.19, 0);
    // Every payment but the last is the same.
    expect(new Set(s.slice(0, -1).map((p) => p.amount)).size).toBe(1);
  });

  it("an interest-free loan pays back exactly the principal", () => {
    const s = loanSchedule(90n * ADA, loan({ annualRatePct: 0, termMonths: 3 }));
    expect(sum(s)).toBe(90n * ADA);
  });

  it("the owed total is never below the principal", () => {
    for (const repayment of ["instalments", "interest_only", "single"] as const) {
      expect(owedPerShare(7n * ADA, loan({ repayment, annualRatePct: 3.5, termMonths: 24 })) >= 7n * ADA).toBe(true);
    }
  });
});

describe("revenue shares", () => {
  it("a cap sets the owed total; no cap sets none", () => {
    const base = { kind: "revenue", revenueSharePct: 5, frequency: "quarterly" } as const;
    expect(owedPerShare(10n * ADA, { ...base, capMultiple: 1.5 })).toBe(15n * ADA);
    expect(owedPerShare(10n * ADA, { ...base, capMultiple: null })).toBe(0n);
  });
});

describe("checks", () => {
  it("rejects incomplete or inconsistent deals", () => {
    expect(dealProblem(loan({}))).toBeNull();
    expect(dealProblem(loan({ termMonths: 10, frequency: "quarterly" }))).not.toBeNull();
    expect(dealProblem(loan({ annualRatePct: -1 }))).not.toBeNull();
    expect(dealProblem(loan({ termMonths: 0 }))).not.toBeNull();
    expect(dealProblem({ kind: "revenue", revenueSharePct: 0, frequency: "monthly", capMultiple: null })).not.toBeNull();
    expect(dealProblem({ kind: "revenue", revenueSharePct: 5, frequency: "monthly", capMultiple: 0.5 })).not.toBeNull();
  });
});

describe("standing", () => {
  const start = Date.UTC(2027, 0, 15);
  const s = loanSchedule(100n * ADA, loan({ repayment: "interest_only", frequency: "quarterly" }));
  const owed = sum(s);

  it("on schedule before the first payment, with the next one due", () => {
    const st = standing(s, start, 0n, owed, start + 1000);
    expect(st).toEqual({ state: "on_schedule", next: { due: addMonths(start, 3), amount: 3n * ADA } });
  });

  it("behind once a due date passes unpaid", () => {
    const st = standing(s, start, 0n, owed, addMonths(start, 3) + 1);
    expect(st).toEqual({ state: "behind", overdue: 3n * ADA, since: addMonths(start, 3) });
  });

  it("paying ahead counts toward the next payment", () => {
    const st = standing(s, start, 4n * ADA, owed, addMonths(start, 3) + 1);
    expect(st).toEqual({ state: "on_schedule", next: { due: addMonths(start, 6), amount: 2n * ADA } });
  });

  it("repaid once the owed total is reached", () => {
    expect(standing(s, start, owed, owed, start)).toEqual({ state: "repaid" });
  });
});
