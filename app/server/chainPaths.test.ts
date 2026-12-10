import { describe, expect, it } from "vitest";
import { allowedRead } from "./chainPaths";

const ADDR = "addr_test1wrnkp6c50efzam32kk77r2ps9ujsnwn3dqh52vmrm7w66gqc739tu";
const TX = "a".repeat(64);
const SCRIPT = "e760eb147e522eee2ab5bde1a8302f2509ba71682f453363df9dad20";

describe("allowedRead", () => {
  it("forwards the reads the app and the transaction builder make", () => {
    expect(allowedRead("blocks/latest", "")).toBe(true);
    expect(allowedRead("genesis", "")).toBe(true);
    expect(allowedRead("epochs/latest/parameters", "")).toBe(true);
    expect(allowedRead(`addresses/${ADDR}/utxos`, "?page=2")).toBe(true);
    expect(allowedRead(`addresses/${ADDR}/utxos/${SCRIPT}53`, "")).toBe(true);
    expect(allowedRead(`txs/${TX}`, "")).toBe(true);
    expect(allowedRead(`txs/${TX}/utxos`, "")).toBe(true);
    expect(allowedRead(`scripts/${SCRIPT}/cbor`, "")).toBe(true);
  });
  it("refuses everything else, so the key is not a general gateway", () => {
    expect(allowedRead("accounts/stake_test1abc", "")).toBe(false);
    expect(allowedRead("assets/policy/" + SCRIPT, "")).toBe(false);
    expect(allowedRead("pools", "")).toBe(false);
    expect(allowedRead("metadata/txs/labels", "")).toBe(false);
    expect(allowedRead("", "")).toBe(false);
    expect(allowedRead("blocks/latest/../../health", "")).toBe(false);
    expect(allowedRead(`addresses/${ADDR}/transactions`, "")).toBe(false);
    expect(allowedRead(`txs/${TX}/metadata`, "")).toBe(false);
  });
  it("refuses query strings other than paging", () => {
    expect(allowedRead("blocks/latest", "?x=1")).toBe(false);
    expect(allowedRead(`addresses/${ADDR}/utxos`, "?page=1&evil=1")).toBe(false);
    expect(allowedRead(`addresses/${ADDR}/utxos`, "?page=1&order=desc")).toBe(true);
  });
});
