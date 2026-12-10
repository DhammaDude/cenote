// The provider read paths the hosted chain relay forwards (netlify/functions/chain.mts).
// Deny by default: these are the paths the app and Mesh's transaction builder use.
// Kept separate and pure so the allowlist is unit tested.

const HEX = "[0-9a-f]";
const READS: RegExp[] = [
  /^genesis$/,
  /^blocks\/latest$/,
  new RegExp(`^blocks/${HEX}{64}$`),
  /^epochs\/(latest|[0-9]{1,6})\/parameters$/,
  new RegExp(`^txs/${HEX}{64}(/utxos|/cbor)?$`),
  new RegExp(`^scripts/${HEX}{56}(/cbor|/json)?$`),
  // A bech32 address, optionally narrowed to one asset unit (policy id plus name).
  new RegExp(`^addresses/addr(_test)?1[02-9ac-hj-np-z]{20,200}/utxos(/${HEX}{56,120})?$`),
];

/** Paging the provider adds to list reads. */
const PAGING = /^\?page=[0-9]{1,4}(&count=[0-9]{1,3})?(&order=(asc|desc))?$/;

/** True if the relay may forward a GET of `path` with this query string (`?...` or ""). */
export function allowedRead(path: string, search: string): boolean {
  if (search !== "" && !PAGING.test(search)) return false;
  return READS.some((r) => r.test(path));
}
