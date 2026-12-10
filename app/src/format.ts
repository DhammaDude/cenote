const ADA = 1_000_000n;

/** Lovelace as ADA, without trailing zeros: 12_500_000n -> "12.5". */
export function ada(lovelace: bigint): string {
  const negative = lovelace < 0n;
  const value = negative ? -lovelace : lovelace;
  const whole = (value / ADA).toLocaleString("en-US");
  const frac = (value % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** "12.5" ADA as lovelace. Throws on anything else. */
export function lovelace(text: string): bigint {
  const value = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new Error(`"${text}" is not an ADA amount`);
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole!) * ADA + BigInt(frac.padEnd(6, "0"));
}

export function timeLeft(deadline: number, now: number): string {
  const ms = deadline - now;
  if (ms <= 0) return "closed";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h left`;
  return `${Math.floor(hours / 24)} days left`;
}

export const short = (hex: string, n = 8) => (hex.length > 2 * n ? `${hex.slice(0, n)}...${hex.slice(-n)}` : hex);
