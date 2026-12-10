import type { BuiltTx } from "@meshsdk/core";
import { AGREEMENT_ADA, type AgreementUtxo, type CenoteContract, type PayoutUtxo, type RaiseUtxo } from "cenote-off-chain";
import { useCallback, useEffect, useMemo, useState } from "react";

import { getBlob, getTerms, putBlob, putTerms, type Terms } from "./blobs";
import {
  chain,
  chainNow,
  type Cip30Api,
  configProblem,
  contractFor,
  deployment,
  enableWallet,
  installedWallets,
  isPaused,
} from "./chain";
import { decryptDocument, deriveKeyPair, encryptDocument, type KeyPair, open, parseBundle, seal } from "./crypto";
import { ada, lovelace, short, timeLeft } from "./format";

type Session = { api: Cip30Api; walletName: string; keyHash: string; contract: CenoteContract };

// ------------------------------- helpers -------------------------------------

async function confirmed(hash: string) {
  const { provider } = await chain();
  for (let i = 0; i < 90; i++) {
    try {
      await provider.get(`txs/${hash}`);
      // One more beat so the indexer's UTxO view catches up with the tx.
      await new Promise((r) => setTimeout(r, 3000));
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  throw new Error(`Transaction ${short(hash)} not seen on chain after 6 minutes`);
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "info" in err) return String((err as { info: unknown }).info);
  return String(err);
}

// --------------------------------- app ---------------------------------------

export function App() {
  const problem = configProblem();
  const [session, setSession] = useState<Session | null>(null);
  const [keys, setKeys] = useState<KeyPair | null>(null);
  const [view, setView] = useState<{ page: "list" } | { page: "raise"; id: string } | { page: "create" }>({
    page: "list",
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  /** Sign, submit and wait for a transaction, reporting progress. */
  const run = useCallback(
    async (label: string, build: () => Promise<BuiltTx>, after?: () => void) => {
      setBusy(label);
      setNotice(null);
      try {
        const built = await build();
        await built.sign();
        await built.submit();
        setBusy(`${label}: waiting for the chain`);
        await confirmed(built.txHash);
        setNotice({ kind: "ok", text: `${label}: done (tx ${short(built.txHash)})` });
        after?.();
        refresh();
        // Wallets and indexers can lag a block behind; look again shortly.
        setTimeout(refresh, 12_000);
      } catch (err) {
        setNotice({ kind: "error", text: `${label}: ${errorText(err)}` });
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  /** The wallet's document key pair; asks the wallet to sign a message once. */
  const ensureKeys = useCallback(async (): Promise<KeyPair> => {
    if (keys) return keys;
    if (!session) throw new Error("Connect a wallet first");
    const derived = await deriveKeyPair(session.api);
    setKeys(derived);
    return derived;
  }, [keys, session]);

  if (problem) {
    return (
      <main className="shell">
        <Header session={null} onConnect={() => {}} onHome={() => {}} />
        <p className="notice error">{problem}</p>
      </main>
    );
  }

  const connect = async (id: string, name: string) => {
    setNotice(null);
    try {
      const api = await enableWallet(id);
      const contract = await contractFor(api);
      setSession({ api, walletName: name, keyHash: await contract.walletKeyHash(), contract });
      setKeys(null);
    } catch (err) {
      setNotice({ kind: "error", text: errorText(err) });
    }
  };

  return (
    <main className="shell">
      <Header session={session} onConnect={connect} onHome={() => setView({ page: "list" })} />
      {busy && <p className="notice busy">{busy}...</p>}
      {notice && <p className={`notice ${notice.kind}`}>{notice.text}</p>}
      {view.page === "list" && (
        <RaiseList
          tick={tick}
          onOpen={(id) => setView({ page: "raise", id })}
          onCreate={session ? () => setView({ page: "create" }) : null}
        />
      )}
      {view.page === "create" && session && (
        <CreateRaise
          session={session}
          ensureKeys={ensureKeys}
          busy={busy !== null}
          onCreated={(id) => setView({ page: "raise", id })}
          run={run}
          setNotice={setNotice}
        />
      )}
      {view.page === "raise" && (
        <RaisePage
          id={view.id}
          tick={tick}
          session={session}
          ensureKeys={ensureKeys}
          busy={busy !== null}
          run={run}
          setNotice={setNotice}
        />
      )}
      <footer>
        Cenote on {deployment?.network}. Non-custodial: funds sit in the Cenote script, never with an operator.
        Protocol fee {(deployment?.feeBps ?? 0) / 100}% of a completed raise.
      </footer>
    </main>
  );
}

// -------------------------------- header -------------------------------------

function Header(props: {
  session: Session | null;
  onConnect: (id: string, name: string) => void;
  onHome: () => void;
}) {
  const wallets = useMemo(() => (typeof window === "undefined" ? [] : installedWallets()), []);
  const [paused, setPaused] = useState<boolean | null>(null);
  useEffect(() => {
    if (configProblem()) return;
    isPaused().then(setPaused, () => setPaused(null));
  }, []);
  return (
    <header>
      <button className="brand" onClick={props.onHome}>
        Cenote
      </button>
      <span className="tag">Invest in businesses. Share in their revenue.</span>
      {paused && <span className="paused">New raises and backing are paused</span>}
      <span className="spacer" />
      {props.session ? (
        <span className="wallet">
          {props.session.walletName} · {short(props.session.keyHash, 6)}
        </span>
      ) : wallets.length === 0 ? (
        <span className="wallet">No Cardano wallet found (install one, such as Lace)</span>
      ) : (
        wallets.map((w) => (
          <button key={w.id} onClick={() => props.onConnect(w.id, w.name)}>
            {w.icon && <img src={w.icon} alt="" width={16} height={16} />} Connect {w.name}
          </button>
        ))
      )}
    </header>
  );
}

// ------------------------------ raise list -----------------------------------

function useNow(tick: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    chainNow().then(setNow, () => {});
  }, [tick]);
  return now;
}

function RaiseList(props: { tick: number; onOpen: (id: string) => void; onCreate: (() => void) | null }) {
  const [raises, setRaises] = useState<RaiseUtxo[] | null>(null);
  const [terms, setTerms] = useState<Record<string, Terms | null>>({});
  const [error, setError] = useState<string | null>(null);
  const now = useNow(props.tick);

  useEffect(() => {
    let live = true;
    contractFor(null)
      .then((c) => c.raises())
      .then(async (list) => {
        if (!live) return;
        setRaises(list);
        const entries = await Promise.all(
          list.map(async (r) => [r.raise.id, await getTerms(r.raise.termsHash).catch(() => null)] as const),
        );
        if (live) setTerms(Object.fromEntries(entries));
      })
      .catch((err) => live && setError(errorText(err)));
    return () => {
      live = false;
    };
  }, [props.tick]);

  return (
    <section>
      <div className="row">
        <h1>Raises</h1>
        <span className="spacer" />
        {props.onCreate && <button onClick={props.onCreate}>Start a raise</button>}
      </div>
      {error && <p className="notice error">{error}</p>}
      {raises === null && !error && <p>Loading raises...</p>}
      {raises?.length === 0 && <p>No raises yet. Connect a wallet and start the first one.</p>}
      <div className="cards">
        {raises?.map(({ raise }) => {
          const t = terms[raise.id];
          const pct = Number((raise.raised * 100n) / raise.goal);
          return (
            <button key={raise.id} className="card" onClick={() => props.onOpen(raise.id)}>
              <strong>{t?.name ?? `Raise ${short(raise.id)}`}</strong>
              <span>{t?.summary ?? "Terms not found in the store"}</span>
              <div className="bar">
                <div style={{ width: `${pct}%` }} />
              </div>
              <span>
                {ada(raise.raised)} of {ada(raise.goal)} ADA · {raise.status === "open" ? timeLeft(raise.deadline, now) : raise.status}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ------------------------------ raise page -----------------------------------

type Run = (label: string, build: () => Promise<BuiltTx>, after?: () => void) => Promise<void>;
type SetNotice = (n: { kind: "ok" | "error"; text: string } | null) => void;

function RaisePage(props: {
  id: string;
  tick: number;
  session: Session | null;
  ensureKeys: () => Promise<KeyPair>;
  busy: boolean;
  run: Run;
  setNotice: SetNotice;
}) {
  const { id, session, run } = props;
  const [state, setState] = useState<{
    raise: RaiseUtxo | undefined;
    payouts: PayoutUtxo[];
    agreements: AgreementUtxo[];
    shares: Map<number, bigint>;
    terms: Terms | null;
  } | null>(null);
  const [shares, setShares] = useState("1");
  const [perShare, setPerShare] = useState("1");
  const now = useNow(props.tick);

  useEffect(() => {
    let live = true;
    (async () => {
      const contract = session?.contract ?? (await contractFor(null));
      const raise = await contract.raise(id);
      const [payouts, agreements, walletShares, terms] = await Promise.all([
        contract.payouts(id),
        contract.agreements(id),
        session ? contract.walletShares(id) : Promise.resolve(new Map<number, bigint>()),
        raise ? getTerms(raise.raise.termsHash).catch(() => null) : Promise.resolve(null),
      ]);
      if (live) setState({ raise, payouts, agreements, shares: walletShares, terms });
    })().catch((err) => live && props.setNotice({ kind: "error", text: errorText(err) }));
    return () => {
      live = false;
    };
  }, [id, session, props.tick]);

  if (state === null) return <p>Loading...</p>;
  if (!state.raise) return <p>This raise is closed or does not exist.</p>;

  const r = state.raise.raise;
  const raiseUtxo = state.raise;
  const contract = session?.contract;
  const isBusiness = session?.keyHash === r.business;
  const open_ = r.status === "open";
  const beforeDeadline = now < r.deadline;
  const totalShares = r.goal / r.sharePrice;
  const sold = r.raised / r.sharePrice;
  const mine = state.agreements.find((a) => a.agreement.backer === session?.keyHash);
  const pending = state.agreements.filter((a) => a.agreement.sealedKey === null);
  const round0 = state.shares.get(0) ?? 0n;
  const refundable = r.status === "cancelled" || (open_ && !beforeDeadline && r.raised < r.goal);

  const parseShares = () => {
    if (!/^\d+$/.test(shares) || BigInt(shares) <= 0n) throw new Error("Enter a whole number of shares");
    return BigInt(shares);
  };

  const signTerms = () =>
    run("Sign the terms", async () => contract!.signAgreement(raiseUtxo, (await props.ensureKeys()).publicKey));

  const approve = (a: AgreementUtxo) =>
    run(`Approve ${short(a.agreement.backer, 6)}`, async () => {
      const ownKeys = await props.ensureKeys();
      const bundle = await getBlob(r.docsHash);
      if (!bundle) throw new Error("The documents are missing from the store");
      const docKey = open(parseBundle(bundle).owner, ownKeys);
      return contract!.approve(a, raiseUtxo, seal(docKey, a.agreement.backerKey));
    });

  const readDocs = async () => {
    props.setNotice(null);
    try {
      const sealed = isBusiness ? null : mine?.agreement.sealedKey;
      const ownKeys = await props.ensureKeys();
      const bundle = await getBlob(r.docsHash);
      if (!bundle) throw new Error("The documents are missing from the store");
      const doc = parseBundle(bundle);
      const docKey = open(sealed ?? doc.owner, ownKeys);
      const plain = decryptDocument(doc, docKey);
      const url = URL.createObjectURL(new Blob([new Uint8Array(plain)], { type: doc.type }));
      const a = document.createElement("a");
      a.href = url;
      a.download = doc.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      props.setNotice({ kind: "error", text: `Open documents: ${errorText(err)}` });
    }
  };

  const t = state.terms;
  return (
    <section>
      <h1>{t?.name ?? `Raise ${short(r.id)}`}</h1>
      <p className="lead">{t?.summary}</p>
      <div className="bar big">
        <div style={{ width: `${Number((r.raised * 100n) / r.goal)}%` }} />
      </div>
      <dl className="facts">
        <dt>Raised</dt>
        <dd>
          {ada(r.raised)} of {ada(r.goal)} ADA ({sold.toString()} of {totalShares.toString()} shares)
        </dd>
        <dt>Share price</dt>
        <dd>{ada(r.sharePrice)} ADA</dd>
        <dt>Status</dt>
        <dd>
          {r.status}
          {open_ && ` · ${timeLeft(r.deadline, now)} (${new Date(r.deadline).toLocaleString()})`}
        </dd>
        <dt>Payout rounds</dt>
        <dd>{r.rounds}</dd>
        {t && (
          <>
            <dt>Revenue share</dt>
            <dd>{t.revenueSharePct}% of revenue, {t.payoutSchedule}</dd>
          </>
        )}
        <dt>Raise id</dt>
        <dd className="mono">{r.id}</dd>
      </dl>

      {t && (
        <details>
          <summary>Offering terms and confidentiality</summary>
          <h3>Terms</h3>
          <p className="pre">{t.terms}</p>
          <h3>Confidentiality</h3>
          <p className="pre">{t.confidentiality}</p>
          <p className="small mono">Terms hash on chain: {r.termsHash}</p>
        </details>
      )}

      {!session && <p className="notice">Connect a wallet to back this raise or read its documents.</p>}

      {session && !isBusiness && (
        <div className="panel">
          <h2>Your position</h2>
          <p>
            You hold {[...state.shares.entries()].map(([round, n]) => `${n} share(s) (round ${round})`).join(", ") || "no shares"}.
          </p>
          {open_ && beforeDeadline && sold === totalShares && <p>This raise is fully backed.</p>}
          {open_ && beforeDeadline && sold < totalShares && (
            <div className="row">
              <span>{(totalShares - sold).toString()} share(s) left</span>
              <input value={shares} onChange={(e) => setShares(e.target.value)} size={6} aria-label="Shares" />
              <button
                disabled={props.busy}
                onClick={() => run("Back the raise", async () => contract!.back(raiseUtxo, parseShares()))}
              >
                Back {/^\d+$/.test(shares) ? ada(BigInt(shares) * r.sharePrice) : "?"} ADA
              </button>
            </div>
          )}
          {refundable && round0 > 0n && (
            <button disabled={props.busy} onClick={() => run("Refund", async () => contract!.refund(raiseUtxo, round0))}>
              Refund my {round0.toString()} share(s)
            </button>
          )}
          {state.payouts.map((p) => {
            const held = state.shares.get(p.payout.round) ?? 0n;
            if (held === 0n) return null;
            return (
              <button
                key={p.payout.round}
                disabled={props.busy}
                onClick={() => run(`Claim round ${p.payout.round}`, async () => contract!.claim(p, held))}
              >
                Claim {ada(held * p.payout.perShare)} ADA (round {p.payout.round})
              </button>
            );
          })}

          <h2>Confidential documents</h2>
          {!mine && r.status !== "cancelled" && (
            <>
              <p>
                Sign the offering terms with your wallet to request the business's financial documents. Your signature
                and a one-time document key are recorded on chain. The business decides whether to share.
              </p>
              <button disabled={props.busy} onClick={signTerms}>
                Sign terms and request documents
              </button>
            </>
          )}
          {mine && mine.agreement.sealedKey === null && <p>You signed the terms. Waiting for the business to approve.</p>}
          {mine && mine.agreement.sealedKey !== null && (
            <button onClick={readDocs}>Decrypt and download the documents</button>
          )}
          {mine && (
            <button
              className="quiet"
              disabled={props.busy}
              onClick={() => run("Close agreement", async () => contract!.closeAgreement(mine))}
            >
              Close my agreement (returns its {ada(AGREEMENT_ADA)} ADA deposit)
            </button>
          )}
        </div>
      )}

      {isBusiness && (
        <div className="panel">
          <h2>Manage your raise</h2>
          {open_ && r.raised === r.goal && (
            <button disabled={props.busy} onClick={() => run("Withdraw", async () => contract!.withdraw(raiseUtxo))}>
              Withdraw {ada(r.raised)} ADA
            </button>
          )}
          {open_ && beforeDeadline && (
            <button
              className="quiet"
              disabled={props.busy}
              onClick={() => run("Cancel raise", async () => contract!.cancel(raiseUtxo))}
            >
              Cancel the raise (backers can then refund)
            </button>
          )}
          {r.status === "funded" && (
            <div className="row">
              <input value={perShare} onChange={(e) => setPerShare(e.target.value)} size={8} aria-label="ADA per share" />
              <span>ADA per share</span>
              <button
                disabled={props.busy}
                onClick={() =>
                  run("Deposit payout", async () => contract!.deposit(raiseUtxo, lovelace(perShare)))
                }
              >
                Deposit payout
              </button>
            </div>
          )}
          <button onClick={readDocs}>Open my documents</button>
          <h3>Document requests</h3>
          {pending.length === 0 && <p>No pending requests.</p>}
          {pending.map((a) => (
            <div key={a.agreement.backer} className="row">
              <span className="mono">{short(a.agreement.backer, 8)}</span>
              <button disabled={props.busy} onClick={() => approve(a)}>
                Approve and share key
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ------------------------------ create raise ---------------------------------

const DEFAULT_CONFIDENTIALITY =
  "The backer agrees to keep the business's financial documents confidential, to use them only to evaluate this " +
  "investment, and not to share them with anyone else without the business's written consent.";

function CreateRaise(props: {
  session: Session;
  ensureKeys: () => Promise<KeyPair>;
  busy: boolean;
  onCreated: (id: string) => void;
  run: Run;
  setNotice: SetNotice;
}) {
  const [form, setForm] = useState({
    name: "",
    summary: "",
    revenueSharePct: "5",
    payoutSchedule: "quarterly",
    terms: "",
    confidentiality: DEFAULT_CONFIDENTIALITY,
    goal: "1000",
    price: "10",
    days: "30",
  });
  const [file, setFile] = useState<File | null>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const submit = async () => {
    let createdId = "";
    await props.run(
      "Create raise",
      async () => {
        if (!form.name.trim() || !form.terms.trim()) throw new Error("Name and terms are required");
        if (!file) throw new Error("Attach the financial documents to share with approved backers");
        const goal = lovelace(form.goal);
        const price = lovelace(form.price);
        if (price === 0n || goal % price !== 0n) throw new Error("The goal must be a whole number of shares");
        const days = Number(form.days);
        if (!Number.isFinite(days) || days <= 0 || days > 365) throw new Error("Duration must be 1 to 365 days");
        const pct = Number(form.revenueSharePct);
        if (!Number.isFinite(pct) || pct <= 0 || pct > 100) throw new Error("Revenue share must be 0 to 100%");

        const ownKeys = await props.ensureKeys();
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { bundle } = encryptDocument({ name: file.name, type: file.type, bytes }, ownKeys);
        const docsHash = await putBlob(bundle);
        const termsHash = await putTerms({
          v: 1,
          name: form.name.trim(),
          summary: form.summary.trim(),
          revenueSharePct: pct,
          payoutSchedule: form.payoutSchedule.trim(),
          terms: form.terms.trim(),
          confidentiality: form.confidentiality.trim(),
        });
        const deadline = (await chainNow()) + Math.round(days * 86_400_000);
        const { built, id } = await props.session.contract.createRaise({
          goal,
          sharePrice: price,
          deadline,
          termsHash,
          docsHash,
        });
        createdId = id;
        return built;
      },
      () => props.onCreated(createdId),
    );
  };

  return (
    <section className="form">
      <h1>Start a raise</h1>
      <p>
        Backers buy shares in your raise. If it reaches its goal by the deadline, you withdraw the funds and later deposit
        revenue payouts that holders claim. If it misses, backers take their money back. Your financial documents are
        encrypted in your browser and shared only with backers who sign your terms and whom you approve.
      </p>
      <label>
        Business name <input value={form.name} onChange={set("name")} maxLength={80} />
      </label>
      <label>
        One-line summary <input value={form.summary} onChange={set("summary")} maxLength={200} />
      </label>
      <div className="grid">
        <label>
          Goal (ADA) <input value={form.goal} onChange={set("goal")} />
        </label>
        <label>
          Share price (ADA) <input value={form.price} onChange={set("price")} />
        </label>
        <label>
          Open for (days) <input value={form.days} onChange={set("days")} />
        </label>
        <label>
          Revenue share (%) <input value={form.revenueSharePct} onChange={set("revenueSharePct")} />
        </label>
        <label>
          Payout schedule <input value={form.payoutSchedule} onChange={set("payoutSchedule")} />
        </label>
      </div>
      <label>
        Offering terms (public)
        <textarea value={form.terms} onChange={set("terms")} rows={6} />
      </label>
      <label>
        Confidentiality terms backers sign before seeing documents
        <textarea value={form.confidentiality} onChange={set("confidentiality")} rows={4} />
      </label>
      <label>
        Financial documents (encrypted before upload, 10 MB max)
        <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      <button disabled={props.busy} onClick={submit}>
        Encrypt, upload and create the raise
      </button>
    </section>
  );
}
