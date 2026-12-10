import type { BuiltTx } from "@meshsdk/core";
import { AGREEMENT_ADA, type AgreementUtxo, type CenoteContract, type PayoutUtxo, type RaiseUtxo } from "cenote-off-chain";
import { useCallback, useEffect, useMemo, useState } from "react";

import { getBlob, getTerms, putBlobs, termsFile, type Terms } from "./blobs";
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
import { useToast } from "./toast";
import { Ripples } from "./Ripples";

type Session = { api: Cip30Api; walletName: string; keyHash: string; address: string; contract: CenoteContract };
type View = { page: "list" } | { page: "raise"; id: string } | { page: "create" };
type Run = (label: string, build: () => Promise<BuiltTx>, after?: () => void) => Promise<void>;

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

function useNow(tick: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    chainNow().then(setNow, () => {});
  }, [tick]);
  return now;
}

const pct = (raised: bigint, goal: bigint) => (goal === 0n ? 0 : Number((raised * 100n) / goal));

// --------------------------------- app ---------------------------------------

export function App() {
  const problem = configProblem();
  const { addToast } = useToast();
  const [session, setSession] = useState<Session | null>(null);
  const [keys, setKeys] = useState<KeyPair | null>(null);
  const [view, setView] = useState<View>({ page: "list" });
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const network = deployment?.network;

  /** Sign, submit and wait for a transaction, reporting progress as toasts. */
  const run: Run = useCallback(
    async (label, build, after) => {
      setBusy(label);
      try {
        const built = await build();
        await built.sign();
        await built.submit();
        addToast({ type: "info", message: `${label}: submitted, waiting for the chain`, txHash: built.txHash, network });
        await confirmed(built.txHash);
        addToast({ type: "success", message: `${label}: confirmed`, txHash: built.txHash, network });
        after?.();
        refresh();
        // Wallets and indexers can lag a block behind; look again shortly.
        setTimeout(refresh, 12_000);
      } catch (err) {
        addToast({ type: "error", message: `${label}: ${errorText(err)}`, duration: 12_000 });
      } finally {
        setBusy(null);
      }
    },
    [addToast, network, refresh],
  );

  /** The wallet's document key pair; asks the wallet to sign a message once per device. */
  const ensureKeys = useCallback(async (): Promise<KeyPair> => {
    if (keys) return keys;
    if (!session) throw new Error("Connect a wallet first");
    const derived = await deriveKeyPair(session.api);
    setKeys(derived);
    return derived;
  }, [keys, session]);

  const connect = async (id: string, name: string) => {
    try {
      const api = await enableWallet(id);
      const contract = await contractFor(api);
      setSession({ api, walletName: name, keyHash: await contract.walletKeyHash(), address: await api.getChangeAddress(), contract });
      setKeys(null);
    } catch (err) {
      addToast({ type: "error", message: errorText(err), duration: 12_000 });
    }
  };

  return (
    <div className="app-shell">
      <div className="waterlight" aria-hidden="true" />
      <Ripples />
      <Nav session={session} onConnect={connect} onHome={() => {
          setView({ page: "list" });
          refresh();
        }} />
      <main className="container stack">
        {problem ? (
          <section className="card config-error">
            <p className="error">{problem}</p>
          </section>
        ) : (
          <>
            {busy && (
              <section className="card">
                <p className="muted">
                  <span className="spinner" aria-hidden="true" /> {busy}...
                </p>
              </section>
            )}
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
                onBack={() => setView({ page: "list" })}
              />
            )}
          </>
        )}
        <p className="footer-note">
          Cenote on {network ?? "an unknown network"} · non-custodial: funds sit in the Cenote script, never with an operator ·
          protocol fee {(deployment?.feeBps ?? 0) / 100}% of a completed raise · an Anarchologic Labs app
        </p>
      </main>
    </div>
  );
}

// --------------------------------- nav ---------------------------------------

function Nav(props: { session: Session | null; onConnect: (id: string, name: string) => void; onHome: () => void }) {
  const wallets = useMemo(() => (typeof window === "undefined" ? [] : installedWallets()), []);
  const [walletId, setWalletId] = useState(wallets[0]?.id ?? "");
  const [connecting, setConnecting] = useState(false);
  const [paused, setPaused] = useState<boolean | null>(null);
  useEffect(() => {
    if (configProblem()) return;
    isPaused().then(setPaused, () => setPaused(null));
  }, []);

  return (
    <header className="nav">
      <a
        href="/"
        className="brand-lockup"
        style={{ textDecoration: "none", color: "inherit" }}
        onClick={(e) => {
          e.preventDefault();
          props.onHome();
        }}
      >
        <img src="/cenote-logo.svg" alt="" className="brand-logo" width="41" height="36" />
        <span className="brand-stack">
          <span className="brand-word">Cenote</span>
          <span className="brand-tag">Invest in what you know</span>
        </span>
      </a>
      <div className="nav-actions">
        {paused && <span className="badge badge--expired">New money paused</span>}
        {props.session ? (
          <div className="wallet-connected" title={props.session.address}>
            <span className="wallet-dot" aria-hidden="true" />
            <span>
              {props.session.walletName} · {short(props.session.keyHash, 5)}
            </span>
          </div>
        ) : (
          <div className="wallet-nav">
            <select value={walletId} onChange={(e) => setWalletId(e.target.value)} disabled={connecting}>
              {wallets.length === 0 && <option value="">No wallet found</option>}
              {wallets.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!walletId || connecting}
              onClick={async () => {
                const w = wallets.find((x) => x.id === walletId);
                if (!w) return;
                setConnecting(true);
                await props.onConnect(w.id, w.name);
                setConnecting(false);
              }}
            >
              {connecting && <span className="spinner" aria-hidden="true" />}
              Connect
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

// ------------------------------ raise list -----------------------------------

const HOW = [
  ["Raise", "A business sets a goal, a share price and a deadline. Its financial documents are encrypted in its own browser."],
  ["Back", "Backers buy shares in ADA. The money waits in the contract; if the goal is missed, every backer refunds in full."],
  ["Read the books", "A backer signs the business's confidentiality terms with their wallet. Once approved, only they can open the documents."],
  ["Share revenue", "The business deposits payouts per share. Holders claim their part; the contract stops anyone claiming twice."],
] as const;

function RaiseList(props: { tick: number; onOpen: (id: string) => void; onCreate: (() => void) | null }) {
  const [raises, setRaises] = useState<RaiseUtxo[] | null>(null);
  const [terms, setTerms] = useState<Record<string, Terms | null>>({});
  const [error, setError] = useState<string | null>(null);
  const now = useNow(props.tick);
  // Look again every 20 s while the list is open, so new raises show up.
  const [poll, setPoll] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setPoll((n) => n + 1), 20_000);
    return () => clearInterval(timer);
  }, []);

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
  }, [props.tick, poll]);

  return (
    <>
      <section className="card hero">
        <h1>Invest in businesses you believe in. Share in their revenue.</h1>
        <p className="muted">
          Cenote is investment crowdfunding on Cardano. Funds sit in the contract, never with us, and a business's real
          financials are shared only with backers it approves.
        </p>
        <div className="how-grid">
          {HOW.map(([title, text], i) => (
            <div className="how-step" key={title}>
              <span className="how-step__n">Step {i + 1}</span>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </div>
      </section>

      <div className="section-heading">
        <h2>Open raises</h2>
        {props.onCreate ? (
          <button type="button" className="primary" onClick={props.onCreate}>
            Start a raise
          </button>
        ) : (
          <span className="muted">Connect a wallet to start a raise</span>
        )}
      </div>

      {error && (
        <section className="card">
          <p className="error">{error}</p>
        </section>
      )}
      {raises === null && !error && (
        <section className="card">
          <p className="muted">
            <span className="spinner" aria-hidden="true" /> Reading raises from the chain...
          </p>
        </section>
      )}
      {raises?.length === 0 && (
        <section className="card empty-state">
          <p className="muted">No raises yet. Connect a wallet and start the first one.</p>
        </section>
      )}
      <div className="raise-grid">
        {raises?.map(({ raise }) => {
          const t = terms[raise.id];
          const status = raise.status === "open" && now >= raise.deadline ? "closed" : raise.status;
          return (
            <button type="button" key={raise.id} className="card raise-card" onClick={() => props.onOpen(raise.id)}>
              <span className="campaign-summary__top">
                <span className="campaign-summary__title">{t?.name ?? `Raise ${short(raise.id)}`}</span>
                <span className={`badge badge--${status === "closed" ? "expired" : status}`}>{status}</span>
              </span>
              <span className="muted">{t?.summary ?? "Terms not published in this store"}</span>
              <span className="progress-track progress-track--thin">
                <span className="progress-fill" style={{ width: `${pct(raise.raised, raise.goal)}%` }} />
              </span>
              <span className="campaign-summary__meta mono">
                {ada(raise.raised)} / {ada(raise.goal)} ADA · {ada(raise.sharePrice)} per share
                {raise.status === "open" ? ` · ${timeLeft(raise.deadline, now)}` : ""}
                {t ? ` · ${t.revenueSharePct}% of revenue` : ""}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

// ------------------------------ raise page -----------------------------------

function RaisePage(props: {
  id: string;
  tick: number;
  session: Session | null;
  ensureKeys: () => Promise<KeyPair>;
  busy: boolean;
  run: Run;
  onBack: () => void;
}) {
  const { id, session, run } = props;
  const { addToast } = useToast();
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
    })().catch((err) => live && addToast({ type: "error", message: errorText(err) }));
    return () => {
      live = false;
    };
  }, [id, session, props.tick, addToast]);

  const back = (
    <div>
      <button type="button" onClick={props.onBack}>
        Back to raises
      </button>
    </div>
  );

  if (state === null)
    return (
      <>
        {back}
        <section className="card">
          <p className="muted">
            <span className="spinner" aria-hidden="true" /> Loading the raise...
          </p>
        </section>
      </>
    );
  if (!state.raise)
    return (
      <>
        {back}
        <section className="card">
          <p className="muted">This raise is closed or does not exist.</p>
        </section>
      </>
    );

  const r = state.raise.raise;
  const raiseUtxo = state.raise;
  const contract = session?.contract;
  const isBusiness = session?.keyHash === r.business;
  const isOpen = r.status === "open";
  const beforeDeadline = now < r.deadline;
  const totalShares = r.goal / r.sharePrice;
  const sold = r.raised / r.sharePrice;
  const mine = state.agreements.find((a) => a.agreement.backer === session?.keyHash);
  const pending = state.agreements.filter((a) => a.agreement.sealedKey === null);
  const round0 = state.shares.get(0) ?? 0n;
  const refundable = r.status === "cancelled" || (isOpen && !beforeDeadline && r.raised < r.goal);
  const status = isOpen && !beforeDeadline ? "closed" : r.status;

  const parseShares = () => {
    if (!/^\d+$/.test(shares) || BigInt(shares) <= 0n) throw new Error("Enter a whole number of shares");
    if (BigInt(shares) > totalShares - sold) throw new Error(`Only ${totalShares - sold} share(s) left`);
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
    try {
      const sealed = isBusiness ? null : mine?.agreement.sealedKey;
      const ownKeys = await props.ensureKeys();
      const bundle = await getBlob(r.docsHash);
      if (!bundle) throw new Error("The documents are missing from the store");
      const doc = parseBundle(bundle);
      const plain = decryptDocument(doc, open(sealed ?? doc.owner, ownKeys));
      const url = URL.createObjectURL(new Blob([new Uint8Array(plain)], { type: doc.type }));
      const a = document.createElement("a");
      a.href = url;
      a.download = doc.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      addToast({ type: "error", message: `Open documents: ${errorText(err)}` });
    }
  };

  const t = state.terms;
  return (
    <>
      {back}
      <section className="card stack">
        <div className="campaign-summary__top">
          <h1 style={{ margin: 0 }}>{t?.name ?? `Raise ${short(r.id)}`}</h1>
          <span className={`badge badge--${status === "closed" ? "expired" : status}`}>{status}</span>
        </div>
        {t?.summary && <p className="muted">{t.summary}</p>}
        <span className="progress-track">
          <span className="progress-fill" style={{ width: `${pct(r.raised, r.goal)}%` }} />
        </span>
        <div className="stat-grid">
          <Stat label="Raised" value={`${ada(r.raised)} / ${ada(r.goal)} ADA`} />
          <Stat label="Shares sold" value={`${sold} of ${totalShares}`} />
          <Stat label="Share price" value={`${ada(r.sharePrice)} ADA`} />
          <Stat label={isOpen ? "Closes" : "Payout rounds"} value={isOpen ? timeLeft(r.deadline, now) : String(r.rounds)} />
          {t && <Stat label="Revenue share" value={`${t.revenueSharePct}% · ${t.payoutSchedule}`} />}
        </div>
        <p className="muted mono" style={{ fontSize: "0.72rem" }}>
          Raise {r.id} · closes {new Date(r.deadline).toLocaleString()}
        </p>
      </section>

      {t && (
        <details className="card">
          <summary>Offering terms and confidentiality</summary>
          <h3>Terms</h3>
          <p className="pre">{t.terms}</p>
          <h3>Confidentiality</h3>
          <p className="pre">{t.confidentiality}</p>
          <p className="muted mono" style={{ fontSize: "0.72rem" }}>
            Terms hash on chain: {r.termsHash}
          </p>
        </details>
      )}

      {!session && (
        <section className="card">
          <p className="muted">Connect a wallet to back this raise or request its financial documents.</p>
        </section>
      )}

      {session && !isBusiness && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>Your position</h2>
          <p className="muted">
            {[...state.shares.entries()].map(([round, n]) => `${n} share(s) (round ${round})`).join(", ") || "You hold no shares in this raise."}
          </p>
          {isOpen && beforeDeadline && sold === totalShares && <p className="muted">This raise is fully backed.</p>}
          {isOpen && beforeDeadline && sold < totalShares && (
            <div className="btn-row">
              <input value={shares} onChange={(e) => setShares(e.target.value)} style={{ width: "6rem" }} aria-label="Shares" />
              <button
                type="button"
                className="primary"
                disabled={props.busy}
                onClick={() => run("Back the raise", async () => contract!.back(raiseUtxo, parseShares()))}
              >
                Back {/^\d+$/.test(shares) ? ada(BigInt(shares) * r.sharePrice) : "?"} ADA
              </button>
              <span className="muted">{(totalShares - sold).toString()} share(s) left</span>
            </div>
          )}
          <div className="btn-row">
            {refundable && round0 > 0n && (
              <button type="button" disabled={props.busy} onClick={() => run("Refund", async () => contract!.refund(raiseUtxo, round0))}>
                Refund my {round0.toString()} share(s)
              </button>
            )}
            {state.payouts.map((p) => {
              const held = state.shares.get(p.payout.round) ?? 0n;
              if (held === 0n) return null;
              return (
                <button
                  type="button"
                  className="primary"
                  key={p.payout.round}
                  disabled={props.busy}
                  onClick={() => run(`Claim round ${p.payout.round}`, async () => contract!.claim(p, held))}
                >
                  Claim {ada(held * p.payout.perShare)} ADA (round {p.payout.round})
                </button>
              );
            })}
          </div>

          <h2 style={{ margin: "0.5rem 0 0" }}>Financial documents</h2>
          {!mine && r.status !== "cancelled" && (
            <>
              <p className="muted">
                Sign the confidentiality terms with your wallet to request the business's financials. Your signature is
                recorded on chain with a key only your wallet can use. The business decides whether to share.
              </p>
              <div className="btn-row">
                <button type="button" className="primary" disabled={props.busy} onClick={signTerms}>
                  Sign terms and request documents
                </button>
              </div>
            </>
          )}
          {mine && mine.agreement.sealedKey === null && <p className="muted">You signed the terms. Waiting for the business to approve.</p>}
          <div className="btn-row">
            {mine && mine.agreement.sealedKey !== null && (
              <button type="button" className="primary" onClick={readDocs}>
                Decrypt and download the documents
              </button>
            )}
            {mine && (
              <button type="button" disabled={props.busy} onClick={() => run("Close agreement", async () => contract!.closeAgreement(mine))}>
                Close my agreement (returns its {ada(AGREEMENT_ADA)} ADA deposit)
              </button>
            )}
          </div>
        </section>
      )}

      {isBusiness && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>Manage your raise</h2>
          <div className="btn-row">
            {isOpen && r.raised === r.goal && (
              <button type="button" className="primary" disabled={props.busy} onClick={() => run("Withdraw", async () => contract!.withdraw(raiseUtxo))}>
                Withdraw {ada(r.raised)} ADA
              </button>
            )}
            {isOpen && beforeDeadline && (
              <button type="button" disabled={props.busy} onClick={() => run("Cancel raise", async () => contract!.cancel(raiseUtxo))}>
                Cancel the raise (backers can then refund)
              </button>
            )}
            <button type="button" onClick={readDocs}>
              Open my documents
            </button>
          </div>
          {r.status === "funded" && (
            <div className="btn-row">
              <input value={perShare} onChange={(e) => setPerShare(e.target.value)} style={{ width: "7rem" }} aria-label="ADA per share" />
              <span className="muted">ADA per share</span>
              <button
                type="button"
                className="primary"
                disabled={props.busy}
                onClick={() => run("Deposit payout", async () => contract!.deposit(raiseUtxo, lovelace(perShare)))}
              >
                Deposit payout
              </button>
            </div>
          )}
          <h3 style={{ margin: "0.5rem 0 0" }}>Document requests</h3>
          {pending.length === 0 && <p className="muted">No pending requests.</p>}
          {pending.map((a) => (
            <div key={a.agreement.backer} className="request-row">
              <span className="mono">{short(a.agreement.backer, 8)}</span>
              <button type="button" className="primary" disabled={props.busy} onClick={() => approve(a)}>
                Approve and share key
              </button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat__label">{label}</div>
      <div className="stat__value">{value}</div>
    </div>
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
        const share = Number(form.revenueSharePct);
        if (!Number.isFinite(share) || share <= 0 || share > 100) throw new Error("Revenue share must be 0 to 100%");

        const ownKeys = await props.ensureKeys();
        const bytes = new Uint8Array(await file.arrayBuffer());
        // The encrypted bundle is hex inside JSON (about twice the size) and the store takes 4 MB.
        if (bytes.length > 1_900_000) throw new Error("The document must be under 1.9 MB");
        const { bundle } = encryptDocument({ name: file.name, type: file.type, bytes }, ownKeys);
        const terms = termsFile({
          v: 1,
          name: form.name.trim(),
          summary: form.summary.trim(),
          revenueSharePct: share,
          payoutSchedule: form.payoutSchedule.trim(),
          terms: form.terms.trim(),
          confidentiality: form.confidentiality.trim(),
        });
        // One wallet signature covers both uploads.
        const [docsHash, termsHash] = await putBlobs(props.session.api, [{ bytes: bundle, type: "application/json" }, terms]);
        const deadline = (await chainNow()) + Math.round(days * 86_400_000);
        const { built, id } = await props.session.contract.createRaise({
          goal,
          sharePrice: price,
          deadline,
          termsHash: termsHash!,
          docsHash: docsHash!,
        });
        createdId = id;
        return built;
      },
      () => props.onCreated(createdId),
    );
  };

  return (
    <section className="card stack">
      <h1 style={{ margin: 0 }}>Start a raise</h1>
      <p className="muted">
        Backers buy shares in your raise. If it reaches its goal by the deadline, you withdraw the funds and later deposit
        revenue payouts that holders claim. If it misses, backers take their money back. Your financial documents are
        encrypted in this browser and shared only with backers who sign your terms and whom you approve.
      </p>
      <div className="form-grid">
        <label className="form-group">
          Business name <input value={form.name} onChange={set("name")} maxLength={80} />
        </label>
        <label className="form-group">
          One-line summary <input value={form.summary} onChange={set("summary")} maxLength={200} />
        </label>
        <label className="form-group">
          Goal (ADA) <input value={form.goal} onChange={set("goal")} inputMode="decimal" />
        </label>
        <label className="form-group">
          Share price (ADA) <input value={form.price} onChange={set("price")} inputMode="decimal" />
        </label>
        <label className="form-group">
          Open for (days) <input value={form.days} onChange={set("days")} inputMode="numeric" />
        </label>
        <label className="form-group">
          Revenue share (%) <input value={form.revenueSharePct} onChange={set("revenueSharePct")} inputMode="decimal" />
        </label>
        <label className="form-group">
          Payout schedule <input value={form.payoutSchedule} onChange={set("payoutSchedule")} />
        </label>
      </div>
      <label className="form-group">
        Offering terms (public)
        <textarea value={form.terms} onChange={set("terms")} rows={6} />
      </label>
      <label className="form-group">
        Confidentiality terms backers sign before seeing documents
        <textarea value={form.confidentiality} onChange={set("confidentiality")} rows={4} />
      </label>
      <label className="form-group">
        Financial documents (encrypted before upload, up to 1.9 MB)
        <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      <div className="btn-row">
        <button type="button" className="primary" disabled={props.busy} onClick={submit}>
          Encrypt, upload and create the raise
        </button>
      </div>
    </section>
  );
}
