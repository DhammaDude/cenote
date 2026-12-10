// Chain relay for the hosted site: forwards the app's Blockfrost-style requests
// to Demeter and adds the provider key on the server, so the key never reaches
// a browser. Reads are shared for a few seconds (the free provider tier refuses
// bursts); only transaction submission and evaluation may POST.

const POSTS = new Set(["tx/submit", "utils/txs/evaluate", "utils/txs/evaluate/utxos"]);
const READ_TTL_MS = 4_000;
const MAX_BODY = 512 * 1024;

type Cached = { at: number; status: number; type: string; body: ArrayBuffer };
const reads = new Map<string, Cached>();

function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

const reply = (status: number, body: BodyInit | null, type = "text/plain") =>
  new Response(body, {
    status,
    headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });

export default async (req: Request): Promise<Response> => {
  const key = process.env.DEMETER_API_KEY?.trim();
  const network = process.env.CARDANO_NETWORK?.trim() || "preprod";
  if (!key) return reply(500, "chain relay not configured");
  if (network === "mainnet") return reply(403, "this relay serves test networks only");

  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/chain\/?/, "");
  if (!/^[A-Za-z0-9_./-]*$/.test(path) || path.includes("..")) return reply(400, "bad path");
  const target = `https://${key}.cardano-${network}.blockfrost-m1.demeter.run/api/v0/${path}${url.search}`;

  if (req.method === "GET") {
    const id = path + url.search;
    const hit = reads.get(id);
    const now = Date.now();
    if (hit && now - hit.at < READ_TTL_MS) return reply(hit.status, hit.body.slice(0), hit.type);
    const res = await fetch(target, { headers: { Accept: "application/json" } });
    const body = await res.arrayBuffer();
    const type = res.headers.get("content-type") ?? "application/json";
    if (res.ok || res.status === 404) {
      reads.set(id, { at: now, status: res.status, type, body });
      if (reads.size > 500) reads.delete(reads.keys().next().value!);
    }
    return reply(res.status, body, type);
  }

  if (req.method === "POST") {
    if (!POSTS.has(path)) return reply(405, "method not allowed");
    if (!sameOrigin(req)) return reply(403, "cross-origin requests are not allowed");
    const body = await req.arrayBuffer();
    if (body.byteLength > MAX_BODY) return reply(413, "transaction too large");
    const res = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": req.headers.get("content-type") ?? "application/cbor" },
      body,
    });
    return reply(res.status, await res.arrayBuffer(), res.headers.get("content-type") ?? "application/json");
  }

  return reply(405, "method not allowed");
};

export const config = { path: "/api/chain/*" };
