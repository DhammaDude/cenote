import { describe, expect, it } from "vitest";
import { dealProblem, type Deal } from "./deals";
import { parseTerms, termsProblem } from "./terms";

const good = {
  v: 2,
  name: "Bakery",
  summary: "Ovens",
  deal: { kind: "revenue", revenueSharePct: 5, frequency: "quarterly", capMultiple: null },
  terms: "5% of revenue",
  confidentiality: "Keep it private",
};
const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

describe("termsProblem", () => {
  it("accepts well-formed terms", () => {
    expect(termsProblem(good)).toBeNull();
  });
  it("refuses text fields that are not text, which would break the page for everyone", () => {
    expect(termsProblem({ ...good, name: { evil: true } })).not.toBeNull();
    expect(termsProblem({ ...good, summary: 5 })).not.toBeNull();
    expect(termsProblem({ ...good, terms: ["a"] })).not.toBeNull();
    expect(termsProblem({ ...good, confidentiality: null })).not.toBeNull();
  });
  it("refuses oversize text, an empty name and other versions", () => {
    expect(termsProblem({ ...good, name: "x".repeat(81) })).not.toBeNull();
    expect(termsProblem({ ...good, terms: "x".repeat(20_001) })).not.toBeNull();
    expect(termsProblem({ ...good, name: "   " })).not.toBeNull();
    expect(termsProblem({ ...good, v: 1 })).not.toBeNull();
    expect(termsProblem(null)).not.toBeNull();
    expect(termsProblem("terms")).not.toBeNull();
  });
});

describe("parseTerms", () => {
  it("reads good terms and refuses broken JSON", () => {
    expect(parseTerms(bytes(good))?.name).toBe("Bakery");
    expect(parseTerms(new TextEncoder().encode("{not json"))).toBeNull();
    expect(parseTerms(new Uint8Array([0xff, 0xfe, 0x00]))).toBeNull();
  });
  it("drops a malformed showcase but keeps the terms", () => {
    const t = parseTerms(bytes({ ...good, profile: { links: [{ kind: "x", url: "javascript:alert(1)" }] } }));
    expect(t?.name).toBe("Bakery");
    expect(t?.profile).toBeUndefined();
  });
});

describe("dealProblem shape checks", () => {
  const loan = { kind: "loan", repayment: "instalments", annualRatePct: 9, termMonths: 12, frequency: "monthly" };
  it("refuses unknown kinds, repayments and frequencies", () => {
    expect(dealProblem({ ...loan, kind: "gift" } as unknown as Deal)).not.toBeNull();
    expect(dealProblem({ ...loan, repayment: "whenever" } as unknown as Deal)).not.toBeNull();
    expect(dealProblem({ ...loan, frequency: "constructor" } as unknown as Deal)).not.toBeNull();
    expect(dealProblem({ ...good.deal, frequency: "weekly" } as unknown as Deal)).not.toBeNull();
    expect(dealProblem(null as unknown as Deal)).not.toBeNull();
  });
  it("refuses numbers sent as text and a missing cap", () => {
    expect(dealProblem({ ...loan, annualRatePct: "9" } as unknown as Deal)).not.toBeNull();
    expect(dealProblem({ kind: "revenue", revenueSharePct: 5, frequency: "monthly" } as unknown as Deal)).not.toBeNull();
  });
  it("still accepts every real deal type", () => {
    expect(dealProblem(loan as Deal)).toBeNull();
    expect(dealProblem({ ...loan, repayment: "single" } as Deal)).toBeNull();
    expect(dealProblem({ ...loan, repayment: "interest_only", frequency: "quarterly" } as Deal)).toBeNull();
    expect(dealProblem(good.deal as Deal)).toBeNull();
  });
});
