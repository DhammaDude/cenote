import { type Deal, dealProblem } from "./deals";
import { type Profile, profileProblem } from "./profile";

/** Public offering terms. Their SHA-256 is the raise's `terms_hash`. */
export type Terms = {
  v: 2;
  name: string;
  summary: string;
  /** What backers get back: a revenue share or a loan, with its numbers. */
  deal: Deal;
  terms: string;
  confidentiality: string;
  /** Optional public showcase: logo, cover, gallery, about text and links. */
  profile?: Profile;
};

/** Longest text the app accepts in each field (the create form uses the same limits). */
export const TERMS_LIMITS = { name: 80, summary: 200, terms: 20_000, confidentiality: 5_000 } as const;

/**
 * Why a terms file cannot be shown, or null. Anyone can publish a terms file for
 * their own raise, so every field is checked before the page renders it: a field
 * of the wrong kind would otherwise break the page for every visitor.
 */
export function termsProblem(t: unknown): string | null {
  if (typeof t !== "object" || t === null || Array.isArray(t)) return "The terms are malformed";
  const q = t as Record<string, unknown>;
  if (q.v !== 2) return "Unknown terms version";
  for (const [field, max] of Object.entries(TERMS_LIMITS)) {
    const value = q[field];
    if (typeof value !== "string") return `The terms' ${field} is missing`;
    if (value.length > max) return `The terms' ${field} is longer than ${max} characters`;
  }
  if (!(q.name as string).trim()) return "The terms have no name";
  const deal = dealProblem(q.deal as Deal);
  if (deal) return deal;
  return null;
}

/**
 * Read terms JSON. Returns null when they cannot be shown. A malformed showcase
 * is dropped, never shown: the terms themselves still stand.
 */
export function parseTerms(bytes: Uint8Array): Terms | null {
  let terms: Terms;
  try {
    terms = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Terms;
  } catch {
    return null;
  }
  if (termsProblem(terms) !== null) return null;
  if (terms.profile !== undefined && profileProblem(terms.profile) !== null) delete terms.profile;
  return terms;
}
