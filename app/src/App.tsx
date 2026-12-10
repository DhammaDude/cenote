import type { BuiltTx } from "@meshsdk/core";
import {
  AGREEMENT_ADA,
  type AgreementUtxo,
  backedOf,
  type BackingUtxo,
  BACKING_DEPOSIT,
  type CenoteContract,
  DAY_MS,
  defaultMinTarget,
  type PayoutUtxo,
  type Raise,
  type RaiseUtxo,
  remainingPerShare,
  settlementFees,
} from "cenote-off-chain";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { getBlob, getTerms, putBlobs, termsFile, type Terms, type UploadFile } from "./blobs";
import { TERMS_LIMITS, termsProblem } from "./terms";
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
import {
  addMonths,
  type Deal,
  dealKind,
  dealProblem,
  dealSummary,
  type Frequency,
  FREQUENCY_LABEL,
  loanSchedule,
  owedPerShare,
  type Repayment,
  REPAYMENT_LABEL,
  standing,
} from "./deals";
import {
  decryptDocument,
  deriveKeyPair,
  encryptDocument,
  type KeyPair,
  open,
  parseBundle,
  seal,
  sha256Hex,
} from "./crypto";
import { ada, lovelace, short, timeLeft } from "./format";
import { prepareImage, useBlobImage } from "./images";
import {
  ABOUT_MAX,
  GALLERY_MAX,
  imageType,
  initials,
  LINK_KINDS,
  LINK_LABEL,
  type LinkKind,
  linkProblem,
  LOCATION_MAX,
  type Profile,
  profileProblem,
} from "./profile";
import { useToast } from "./toast";
import { Ripples } from "./Ripples";

type Session = { api: Cip30Api; walletName: string; keyHash: string; address: string; contract: CenoteContract };
type View = { page: "list" } | { page: "raise"; id: string } | { page: "create" };
type Run = (label: string, build: () => Promise<BuiltTx>, after?: () => void) => Promise<void>;

// ------------------------------- helpers -------------------------------------

/**
 * Wait until a transaction is on chain and the wallet's address lists its
 * change: an indexer can serve the transaction before its address index
 * catches up, and the next transaction would then spend inputs this one spent.
 */
async function confirmed(hash: string, address?: string) {
  const { provider } = await chain();
  let seen = 0;
  for (let i = 0; i < 90; i++) {
    try {
      await provider.get(`txs/${hash}`);
      seen++;
      // A wallet may send change to another of its addresses: give up waiting
      // for this one after about half a minute.
      if (!address || seen > 8 || (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === hash)) {
        // One more beat for the wallet's own view.
        await new Promise((r) => setTimeout(r, 1500));
        return;
      }
    } catch {
      // not indexed yet
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error(`Transaction ${short(hash)} not seen on chain after 6 minutes`);
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    // Mesh wraps the ledger's or the provider's reason in `cause`.
    const cause = (err as { cause?: unknown }).cause;
    const reason =
      cause instanceof Error ? cause.message : typeof cause === "string" ? cause : cause ? JSON.stringify(cause) : "";
    return reason && !err.message.includes(reason) ? `${err.message} (${reason.slice(0, 600)})` : err.message;
  }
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

const pct = (raised: bigint, goal: bigint) => (goal === 0n ? 0 : Math.min(100, Number((raised * 100n) / goal)));

/** Money in a raise: settled into shares, plus backings still waiting. */
function money(raise: Raise, backings: BackingUtxo[]) {
  const pending = backedOf(
    backings.filter((b) => b.backing.id === raise.id),
    raise.sharePrice,
  );
  // Waiting backings of a cancelled raise are refunds, not money raised.
  const counted = raise.status === "cancelled" ? 0n : pending;
  return { pending, backed: raise.raised + counted };
}

/** How a raise reads to people: open, locked (succeeded), closed (missed), cancelled. */
function statusOf(raise: Raise, now: number): { label: string; badge: string } {
  if (raise.status === "funded") return { label: "funded", badge: "funded" };
  if (raise.status === "cancelled") return { label: "cancelled", badge: "cancelled" };
  if (now >= raise.deadline) return { label: "missed", badge: "expired" };
  return { label: "open", badge: "open" };
}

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
        await confirmed(built.txHash, session?.address);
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
    [addToast, network, refresh, session],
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
      // Bech32, as backings record it (CIP-30 hands out hex).
      setSession({ api, walletName: name, keyHash: await contract.walletKeyHash(), address: await contract.walletAddress(), contract });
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
          protocol fee {(deployment?.feeBps ?? 0) / 100}% of a successful raise, paid by the business · refunds are free ·
          an Anarchologic Labs app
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

const FOR_BUSINESSES = [
  ["Set your terms", "A goal, a minimum you can work with, a share price, a deadline of 7 to 90 days, and the share of revenue you offer."],
  ["Share your books privately", "Your financials are encrypted in your browser. Only backers who sign your confidentiality terms, and whom you approve, can open them."],
  ["Get funded", "Reach your minimum before the deadline and the money comes to you as backings settle. The 3% fee is only taken on success."],
] as const;

const FOR_BACKERS = [
  ["Back what you know", "Buy shares in ADA. Your money waits in its own place in the contract, not with us and not yet with the business."],
  ["Change your mind", "Take your backing back any time until the raise reaches its target. If it misses, you get every lovelace back, free."],
  ["Share in revenue", "When the business pays out, each share claims its part. The contract stops anyone claiming twice."],
] as const;

function RaiseList(props: { tick: number; onOpen: (id: string) => void; onCreate: (() => void) | null }) {
  const [raises, setRaises] = useState<RaiseUtxo[] | null>(null);
  const [backings, setBackings] = useState<BackingUtxo[]>([]);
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
      .then(async (c) => [await c.raises(), await c.backings()] as const)
      .then(async ([list, waiting]) => {
        if (!live) return;
        // A cancelled raise with nothing left to refund concerns nobody: leave it out.
        setRaises(
          list.filter(
            (r) => r.raise.status !== "cancelled" || waiting.some((b) => b.backing.id === r.raise.id),
          ),
        );
        setBackings(waiting);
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

  // A raise whose terms were never published here (a command-line test raise, for example) is left out,
  // unless backings still wait on it, so nobody loses sight of money they can take back.
  const shown = raises?.filter(
    (r) => terms[r.raise.id] !== null || backings.some((b) => b.backing.id === r.raise.id),
  );

  return (
    <>
      <section className="card hero">
        <h1>Decentralized capital for real businesses. Raise or invest on-chain, and share in the revenue.</h1>
        <p className="muted">
          Cenote is an investment crowdfunding protocol on Cardano. Every backing is held by a smart contract, never by
          us, and moves only under the raise's rules. A business's financials are encrypted client-side and shared only
          with backers it approves.
        </p>
        <div className="audience-grid">
          <div className="audience">
            <h2>Raise money for your business</h2>
            <ol className="audience__steps">
              {FOR_BUSINESSES.map(([title, text]) => (
                <li key={title}>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
            {props.onCreate ? (
              <button type="button" className="primary" onClick={props.onCreate}>
                Start a raise
              </button>
            ) : (
              <span className="muted">Connect a wallet to start a raise</span>
            )}
          </div>
          <div className="audience">
            <h2>Back a business you believe in</h2>
            <ol className="audience__steps">
              {FOR_BACKERS.map(([title, text]) => (
                <li key={title}>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
            <a className="button-link" href="#raises">
              See open raises
            </a>
          </div>
        </div>
      </section>

      <div className="section-heading" id="raises">
        <h2>Raises</h2>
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
      {shown?.length === 0 && (
        <section className="card empty-state">
          <p className="muted">No raises yet. Connect a wallet and start the first one.</p>
        </section>
      )}
      <div className="raise-grid">
        {shown?.map(({ raise }) => {
          const t = terms[raise.id];
          const status = statusOf(raise, now);
          const { backed } = money(raise, backings);
          return (
            <button type="button" key={raise.id} className="card raise-card" onClick={() => props.onOpen(raise.id)}>
              <Cover hash={t?.profile?.cover} className="raise-card__cover">
                <Logo hash={t?.profile?.logo} name={t?.name ?? raise.id} size="sm" />
              </Cover>
              <span className="raise-card__body">
                <span className="campaign-summary__top">
                  <span className="campaign-summary__title">{t?.name ?? `Raise ${short(raise.id)}`}</span>
                  <span className={`badge badge--${status.badge}`}>{status.label}</span>
                </span>
                {t?.profile?.location && <span className="raise-card__location">{t.profile.location}</span>}
                <span className="muted">{t?.summary ?? "Terms not published in this store"}</span>
                <Progress backed={backed} raise={raise} thin />
                <span className="campaign-summary__meta mono">
                  {ada(backed)} / {ada(raise.goal)} ADA · {ada(raise.sharePrice)} per share
                  {raise.status === "open" ? ` · ${timeLeft(raise.deadline, now)}` : ""}
                  {t ? ` · ${dealKind(t.deal)}` : ""}
                </span>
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
    backings: BackingUtxo[];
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
      const [backings, payouts, agreements, walletShares, terms] = await Promise.all([
        contract.backings(id),
        contract.payouts(id),
        contract.agreements(id),
        session ? contract.walletShares(id) : Promise.resolve(new Map<number, bigint>()),
        raise ? getTerms(raise.raise.termsHash).catch(() => null) : Promise.resolve(null),
      ]);
      if (live) setState({ raise, backings, payouts, agreements, shares: walletShares, terms });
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
  const { backed, pending } = money(r, state.backings);
  const sharesLeft = backed >= r.goal ? 0n : (r.goal - backed) / r.sharePrice;
  const totalShares = r.goal / r.sharePrice;
  const myBackings = state.backings.filter((b) => b.backing.backer === session?.address);
  const myPending = myBackings.reduce((n, b) => n + b.backing.shares, 0n);
  const mine = state.agreements.find((a) => a.agreement.backer === session?.keyHash);
  const requests = state.agreements.filter((a) => a.agreement.sealedKey === null);
  const status = statusOf(r, now);
  const canLock = isOpen && beforeDeadline && backed >= r.minTarget;
  const refundable = r.status === "cancelled" || (isOpen && !beforeDeadline);
  const fees = settlementFees(r.goal, contract?.feeBps ?? deployment?.feeBps ?? 0);
  const deal = state.terms?.deal;
  const nextDue = (() => {
    if (deal?.kind !== "loan") return null;
    const st = standing(loanSchedule(r.sharePrice, deal), r.deadline, r.paidPerShare, r.owedPerShare, now);
    if (st.state === "behind") return st.overdue;
    if (st.state === "on_schedule" && st.next) return st.next.amount;
    return null;
  })();

  const parseShares = () => {
    if (!/^\d+$/.test(shares) || BigInt(shares) <= 0n) throw new Error("Enter a whole number of shares");
    if (BigInt(shares) > sharesLeft) throw new Error(`Only ${sharesLeft} share(s) left`);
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
      a.download = safeDownloadName(doc.name);
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      addToast({ type: "error", message: `Open documents: ${errorText(err)}` });
    }
  };

  const t = state.terms;
  const stage = isOpen
    ? beforeDeadline
      ? backed >= r.minTarget
        ? `The minimum is reached. The raise locks when the goal is backed, or near the deadline. Until then backers can still take their backing back.`
        : `It needs ${ada(r.minTarget - backed)} ADA more by the deadline to reach its minimum. If it misses, every backing is refunded in full.`
      : "This raise missed its deadline. Every backing is refunded in full, at no cost to backers."
    : r.status === "funded"
      ? pending > 0n
        ? "This raise succeeded and is locked. Backings are being settled: shares to backers, money to the business."
        : "This raise succeeded. Every backing has been settled into shares."
      : "The business cancelled this raise. Every backing is refunded in full, at no cost to backers.";

  return (
    <>
      {back}
      <section className="card stack showcase">
        <Cover hash={t?.profile?.cover} className="showcase__cover" />
        <div className="showcase__head">
          <Logo hash={t?.profile?.logo} name={t?.name ?? r.id} size="lg" />
          <div className="showcase__title">
            <div className="campaign-summary__top">
              <h1 style={{ margin: 0 }}>{t?.name ?? `Raise ${short(r.id)}`}</h1>
              <span className={`badge badge--${status.badge}`}>{status.label}</span>
            </div>
            {t?.profile?.location && <p className="showcase__location">{t.profile.location}</p>}
          </div>
        </div>
        {t?.summary && <p className="showcase__summary">{t.summary}</p>}
        {t?.profile?.links && t.profile.links.length > 0 && <Links links={t.profile.links} />}
        <Progress backed={backed} raise={r} />
        <p className="muted">{stage}</p>
        <div className="stat-grid">
          <Stat label="Backed" value={`${ada(backed)} / ${ada(r.goal)} ADA`} />
          <Stat label="Minimum to succeed" value={`${ada(r.minTarget)} ADA`} />
          <Stat label="Share price" value={`${ada(r.sharePrice)} ADA`} />
          <Stat label="Shares" value={`${(backed / r.sharePrice).toString()} of ${totalShares}`} />
          <Stat
            label={isOpen ? "Deadline" : "Payout rounds"}
            value={isOpen ? timeLeft(r.deadline, now) : String(r.rounds)}
          />
          {t && <Stat label={dealKind(t.deal)} value={dealSummary(t.deal)} />}
        </div>
        <p className="muted mono" style={{ fontSize: "0.72rem" }}>
          Raise {r.id} · deadline {new Date(r.deadline).toLocaleString()}
        </p>
      </section>

      {t?.profile && (t.profile.about || (t.profile.gallery?.length ?? 0) > 0) && <About profile={t.profile} />}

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

      {t && <RepaymentCard raise={r} deal={t.deal} now={now} />}

      {!session && (
        <section className="card">
          <p className="muted">Connect a wallet to back this raise or request its financial documents.</p>
        </section>
      )}

      {session && (canLock || (r.status === "funded" && pending > 0n) || (refundable && pending > 0n)) && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>Move it along</h2>
          <p className="muted">
            The Cenote relayer does these steps on its own. Anyone can also do them now; the contract checks every
            one, so nobody can take money that is not theirs.
          </p>
          <div className="btn-row">
            {canLock && (
              <button
                type="button"
                disabled={props.busy}
                onClick={() => run("Lock the raise", async () => contract!.lock(raiseUtxo, state.backings))}
              >
                Lock the raise now (no more backings)
              </button>
            )}
            {r.status === "funded" && pending > 0n && (
              <button
                type="button"
                disabled={props.busy}
                onClick={() => run("Settle backings", async () => contract!.settle(raiseUtxo, state.backings))}
              >
                Settle backings now
              </button>
            )}
            {refundable && pending > 0n && (
              <button
                type="button"
                disabled={props.busy}
                onClick={() =>
                  run("Refund backings", async () =>
                    contract!.refund(raiseUtxo, myBackings.length > 0 ? myBackings : state.backings),
                  )
                }
              >
                {myBackings.length > 0 ? "Refund my backing now" : "Refund backings now"}
              </button>
            )}
          </div>
        </section>
      )}

      {session && !isBusiness && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>Your position</h2>
          <p className="muted">
            {[
              ...[...state.shares.entries()].map(([round, n]) => `${n} share(s) (round ${round})`),
              ...(myPending > 0n ? [`${myPending} share(s) backed, waiting to settle`] : []),
            ].join(", ") || "You hold no shares in this raise."}
          </p>
          {isOpen && beforeDeadline && sharesLeft === 0n && <p className="muted">This raise is fully backed.</p>}
          {isOpen && beforeDeadline && sharesLeft > 0n && (
            <>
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
                <span className="muted">{sharesLeft.toString()} share(s) left</span>
              </div>
              <p className="muted" style={{ fontSize: "0.82rem" }}>
                Your wallet also puts down a {ada(BACKING_DEPOSIT)} ADA deposit, returned with your shares or your
                refund.
              </p>
            </>
          )}
          <div className="btn-row">
            {isOpen &&
              myBackings.map((b) => (
                <button
                  type="button"
                  key={`${b.utxo.input.txHash}#${b.utxo.input.outputIndex}`}
                  disabled={props.busy}
                  onClick={() => run("Take back my backing", async () => contract!.cancelBacking(b, raiseUtxo))}
                >
                  Take back my {b.backing.shares.toString()} share(s) ({ada(b.backing.shares * r.sharePrice)} ADA)
                </button>
              ))}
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
          {isOpen && (
            <p className="muted">
              If the full goal is backed you receive {ada(fees.business)} ADA: {ada(fees.fee)} ADA protocol fee and{" "}
              {ada(fees.relay)} ADA relay fee come off. Nothing is charged if the raise misses.
            </p>
          )}
          <div className="btn-row">
            {isOpen && (
              <button type="button" disabled={props.busy} onClick={() => run("Cancel raise", async () => contract!.cancel(raiseUtxo))}>
                Cancel the raise (every backing is refunded)
              </button>
            )}
            <button type="button" onClick={readDocs}>
              Open my documents
            </button>
          </div>
          {r.status === "funded" && r.raised > 0n && remainingPerShare(r) === 0n && (
            <p className="muted">Your deposits have reached the total this raise owes per share. Nothing more is due.</p>
          )}
          {r.status === "funded" && r.raised > 0n && remainingPerShare(r) !== 0n && pending > 0n && (
            <p className="muted">
              {state.backings.length} backing(s) are still settling into shares. Deposit once they have settled, so every
              share receives the payment. The relayer settles them, or use "Settle backings now" above.
            </p>
          )}
          {r.status === "funded" && r.raised > 0n && remainingPerShare(r) !== 0n && pending === 0n && (
            <div className="btn-row">
              <input value={perShare} onChange={(e) => setPerShare(e.target.value)} style={{ width: "7rem" }} aria-label="ADA per share" />
              <span className="muted">
                ADA per share, for {(r.raised / r.sharePrice).toString()} shares
                {nextDue !== null ? ` (next payment due: ${ada(nextDue)} ADA per share)` : ""}
                {remainingPerShare(r) !== null ? ` · ${ada(remainingPerShare(r)!)} ADA per share left to pay` : ""}
              </span>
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
          {requests.length === 0 && <p className="muted">No pending requests.</p>}
          {requests.map((a) => (
            <div key={`${a.utxo.input.txHash}#${a.utxo.input.outputIndex}`} className="request-row">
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

/** What the raise owes backers, what it has paid, and whether it is on schedule. */
function RepaymentCard({ raise, deal, now }: { raise: Raise; deal: Deal; now: number }) {
  const expected = owedPerShare(raise.sharePrice, deal);
  // The terms are pinned by their hash, but the owed total is the business's own entry: check they agree.
  const mismatch = expected !== raise.owedPerShare;
  const schedule = deal.kind === "loan" ? loanSchedule(raise.sharePrice, deal) : [];
  const st = deal.kind === "loan" ? standing(schedule, raise.deadline, raise.paidPerShare, raise.owedPerShare, now) : null;
  const funded = raise.status === "funded";
  const line = (() => {
    if (raise.owedPerShare > 0n && raise.paidPerShare >= raise.owedPerShare) {
      return "Repaid: deposits have reached the total the terms set per share.";
    }
    if (!funded || !st) return null;
    if (st.state === "behind") {
      return `Behind: ${ada(st.overdue)} ADA per share was due by ${new Date(st.since).toLocaleDateString()} and has not been deposited.`;
    }
    if (st.state === "on_schedule" && st.next) {
      return `On schedule. Next payment: ${ada(st.next.amount)} ADA per share by ${new Date(st.next.due).toLocaleDateString()}.`;
    }
    return null;
  })();
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>What backers get back</h2>
      <p className="muted">{dealSummary(deal)}.</p>
      <div className="stat-grid">
        <Stat label="Paid per share" value={`${ada(raise.paidPerShare)} ADA`} />
        <Stat
          label="Owed per share"
          value={raise.owedPerShare > 0n ? `${ada(raise.owedPerShare)} ADA` : "No total set"}
        />
      </div>
      {line && <p className={st?.state === "behind" ? "error" : "muted"}>{line}</p>}
      {mismatch && (
        <p className="error">
          The total recorded on chain ({ada(raise.owedPerShare)} ADA per share) does not match these terms (
          {ada(expected)} ADA per share). Treat this raise with caution.
        </p>
      )}
      {schedule.length > 0 && (
        <details>
          <summary>Payment schedule per share, counted from the deadline</summary>
          <table className="schedule">
            <thead>
              <tr>
                <th>Due</th>
                <th>ADA per share</th>
              </tr>
            </thead>
            <tbody>
              {schedule.map((p) => (
                <tr key={p.month}>
                  <td>{new Date(addMonths(raise.deadline, p.month)).toLocaleDateString()}</td>
                  <td className="mono">{ada(p.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      <p className="muted" style={{ fontSize: "0.82rem" }}>
        {deal.kind === "loan"
          ? "The contract never lets deposits go past the total owed, and records every payment. It cannot make the business pay or pay on time: the schedule is the business's promise, and this page shows whether deposits keep up with it."
          : "Revenue figures are reported by the business and not checked on chain. The contract records every payout" +
            (deal.capMultiple === null ? "." : " and stops them at the cap.")}
      </p>
    </section>
  );
}

/**
 * The name a decrypted document is saved under. The business chose it, so keep
 * only the last path part, drop control characters and cap the length.
 */
function safeDownloadName(raw: unknown): string {
  const base = (typeof raw === "string" ? raw : "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "documents";
}

// ------------------------------- showcase ------------------------------------

/** The business's logo, or its initials on a tinted disc when it has none. */
function Logo({ hash, name, size }: { hash?: string; name: string; size: "sm" | "lg" }) {
  const url = useBlobImage(hash);
  return url ? (
    <img className={`logo logo--${size}`} src={url} alt="" />
  ) : (
    <span className={`logo logo--${size} logo--initials`} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

/** A cover picture as a background, or the water gradient when there is none. */
function Cover({ hash, className, children }: { hash?: string; className: string; children?: ReactNode }) {
  const url = useBlobImage(hash);
  return (
    <span
      className={`${className}${url ? "" : ` ${className}--empty`}`}
      style={url ? { backgroundImage: `url(${url})` } : undefined}
    >
      {children}
    </span>
  );
}

function Links({ links }: { links: { kind: LinkKind; url: string }[] }) {
  return (
    <div className="social-links">
      {links.map((l) => (
        <a key={l.kind} className="social-link" href={l.url} target="_blank" rel="noopener noreferrer nofollow">
          <span className="social-link__mark" aria-hidden="true">
            {LINK_MARK[l.kind]}
          </span>
          {LINK_LABEL[l.kind]}
        </a>
      ))}
    </div>
  );
}

const LINK_MARK: Record<LinkKind, string> = {
  website: "www",
  instagram: "IG",
  x: "X",
  facebook: "f",
  linkedin: "in",
  youtube: "YT",
  tiktok: "TT",
};

function About({ profile }: { profile: Profile }) {
  const [zoom, setZoom] = useState<string | null>(null);
  useEffect(() => {
    if (!zoom) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setZoom(null);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [zoom]);
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>About the business</h2>
      {profile.about && <p className="pre">{profile.about}</p>}
      {profile.gallery && profile.gallery.length > 0 && (
        <div className="gallery">
          {profile.gallery.map((h, i) => (
            <GalleryItem key={`${i}-${h}`} hash={h} onOpen={setZoom} />
          ))}
        </div>
      )}
      {zoom && (
        <button type="button" className="lightbox" onClick={() => setZoom(null)} aria-label="Close picture">
          <img src={zoom} alt="" />
        </button>
      )}
    </section>
  );
}

function GalleryItem({ hash, onOpen }: { hash: string; onOpen: (url: string) => void }) {
  const url = useBlobImage(hash);
  return (
    <button type="button" className="gallery__item" disabled={!url} onClick={() => url && onOpen(url)}>
      {url ? <img src={url} alt="" loading="lazy" /> : <span className="spinner" aria-hidden="true" />}
    </button>
  );
}

/** A small preview of a picture picked in the form, before it is uploaded. */
function PickedPreview({ file, round }: { file: File | null; round?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return setUrl(null);
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url ? <img className={`picked${round ? " picked--round" : ""}`} src={url} alt="" /> : null;
}

/** Backed money against the goal, with a mark at the minimum target. */
function Progress({ backed, raise, thin }: { backed: bigint; raise: Raise; thin?: boolean }) {
  return (
    <span className={`progress-track${thin ? " progress-track--thin" : ""}`}>
      <span className="progress-fill" style={{ width: `${pct(backed, raise.goal)}%` }} />
      <span
        className="progress-min"
        style={{ left: `${pct(raise.minTarget, raise.goal)}%` }}
        title={`Minimum ${ada(raise.minTarget)} ADA`}
      />
    </span>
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

const DEFAULT_DAYS = 30;

/** Milliseconds as days, to two decimals at most. */
const days_ = (ms: number) => String(Math.round((ms / DAY_MS) * 100) / 100);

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
    dealType: "revenue" as "revenue" | Repayment,
    revenueSharePct: "5",
    capMultiple: "1.5",
    frequency: "quarterly" as Frequency,
    annualRatePct: "10",
    termMonths: "24",
    terms: "",
    confidentiality: DEFAULT_CONFIDENTIALITY,
    goal: "1000",
    minTarget: "",
    price: "10",
    days: String(DEFAULT_DAYS),
  });
  const [file, setFile] = useState<File | null>(null);
  const [logo, setLogo] = useState<File | null>(null);
  const [cover, setCover] = useState<File | null>(null);
  const [gallery, setGallery] = useState<File[]>([]);
  const [about, setAbout] = useState("");
  const [location, setLocation] = useState("");
  const [links, setLinks] = useState<Record<LinkKind, string>>(
    Object.fromEntries(LINK_KINDS.map((k) => [k, ""])) as Record<LinkKind, string>,
  );
  const linkIssue = LINK_KINDS.map((k) => (links[k].trim() ? linkProblem(k, links[k].trim()) : null)).find(Boolean) ?? null;
  const durations = props.session.contract.durations;
  const minHint = (() => {
    try {
      return `${ada(defaultMinTarget(lovelace(form.goal), lovelace(form.price)))} (75% of the goal)`;
    } catch {
      return "75% of the goal";
    }
  })();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const deal: Deal =
    form.dealType === "revenue"
      ? {
          kind: "revenue",
          revenueSharePct: Number(form.revenueSharePct),
          frequency: form.frequency,
          capMultiple: form.capMultiple.trim() === "" ? null : Number(form.capMultiple),
        }
      : {
          kind: "loan",
          repayment: form.dealType,
          annualRatePct: Number(form.annualRatePct),
          termMonths: Number(form.termMonths),
          frequency: form.frequency,
        };
  const problem = dealProblem(deal);
  const preview = (() => {
    if (problem) return problem;
    let price: bigint;
    try {
      price = lovelace(form.price);
    } catch {
      return "Enter a share price to see what each share is owed.";
    }
    if (price === 0n) return "Enter a share price to see what each share is owed.";
    const owed = owedPerShare(price, deal);
    if (deal.kind === "revenue") {
      return owed === 0n
        ? `Each ${ada(price)} ADA share receives ${deal.revenueSharePct}% of revenue, split across all shares, with no end date.`
        : `Each ${ada(price)} ADA share receives revenue payouts until it has been paid ${ada(owed)} ADA in total.`;
    }
    const s = loanSchedule(price, deal);
    const first = s[0]!;
    return (
      `Each ${ada(price)} ADA share is owed ${ada(owed)} ADA in total: ` +
      (deal.repayment === "single"
        ? `one payment ${deal.termMonths} months after the deadline.`
        : `${s.length} payments, the first ${ada(first.amount)} ADA, ${FREQUENCY_LABEL[deal.frequency]} from the deadline.`)
    );
  })();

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
        const minTarget = form.minTarget.trim() ? lovelace(form.minTarget) : defaultMinTarget(goal, price);
        if (minTarget <= 0n || minTarget > goal || minTarget % price !== 0n) {
          throw new Error("The minimum must be a whole number of shares, up to the goal");
        }
        const { min, max } = props.session.contract.durations;
        const days = Number(form.days);
        // On a public network: 7 to 90 days. A local devnet deployment may allow shorter.
        const ms = Math.round(days * DAY_MS);
        if (!Number.isFinite(days) || ms < min + 10 * 60_000 || ms > max) {
          throw new Error(`The deadline must be ${days_(min)} to ${days_(max)} days away`);
        }
        if (problem) throw new Error(problem);

        const ownKeys = await props.ensureKeys();
        const bytes = new Uint8Array(await file.arrayBuffer());
        // The encrypted bundle is hex inside JSON (about twice the size) and the store takes 4 MB.
        if (bytes.length > 1_900_000) throw new Error("The document must be under 1.9 MB");
        const { bundle } = encryptDocument({ name: file.name, type: file.type, bytes }, ownKeys);

        // The public showcase: pictures are resized (which also drops camera metadata) and referenced by hash.
        if (linkIssue) throw new Error(linkIssue);
        if (gallery.length > GALLERY_MAX) throw new Error(`Pick up to ${GALLERY_MAX} gallery pictures`);
        const pictures: UploadFile[] = [];
        const picture = async (f: File | null, side: number, keepAlpha = false) => {
          if (!f) return undefined;
          const bytes = await prepareImage(f, side, keepAlpha);
          const type = imageType(bytes);
          if (!type) throw new Error(`${f.name}: this picture could not be prepared`);
          pictures.push({ bytes, type });
          return sha256Hex(bytes);
        };
        const profile: Profile = {};
        const logoHash = await picture(logo, 512, true);
        const coverHash = await picture(cover, 1600);
        const galleryHashes: string[] = [];
        for (const g of gallery) galleryHashes.push((await picture(g, 1600))!);
        if (logoHash) profile.logo = logoHash;
        if (coverHash) profile.cover = coverHash;
        if (galleryHashes.length) profile.gallery = galleryHashes;
        if (about.trim()) profile.about = about.trim();
        if (location.trim()) profile.location = location.trim();
        const linkList = LINK_KINDS.filter((k) => links[k].trim()).map((k) => ({ kind: k, url: links[k].trim() }));
        if (linkList.length) profile.links = linkList;
        const showcaseIssue = profileProblem(profile);
        if (showcaseIssue) throw new Error(showcaseIssue);

        const termsValue: Terms = {
          v: 2,
          name: form.name.trim(),
          summary: form.summary.trim(),
          deal,
          terms: form.terms.trim(),
          confidentiality: form.confidentiality.trim(),
          ...(Object.keys(profile).length ? { profile } : {}),
        };
        // The same check every visitor's browser runs before showing the terms.
        const termsIssue = termsProblem(termsValue);
        if (termsIssue) throw new Error(termsIssue);
        const terms = termsFile(termsValue);
        // One wallet signature covers every upload: documents, pictures, then the terms that name them.
        const hashes = await putBlobs(props.session.api, [{ bytes: bundle, type: "application/json" }, ...pictures, terms]);
        const docsHash = hashes[0];
        const termsHash = hashes[hashes.length - 1];
        const deadline = (await chainNow()) + ms;
        const { built, id } = await props.session.contract.createRaise({
          goal,
          minTarget,
          sharePrice: price,
          deadline,
          termsHash: termsHash!,
          docsHash: docsHash!,
          owedPerShare: owedPerShare(price, deal),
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
        Backers buy shares in your raise. If backings reach your minimum by the deadline, the raise succeeds: the money
        comes to your wallet as each backing settles, less the {(deployment?.feeBps ?? 0) / 100}% protocol fee and a
        0.25% relay fee (at least 1 ADA a settlement). It stops taking backings once your goal is reached. If it misses,
        every backer is refunded in full and you pay nothing. Later you deposit payouts, revenue or loan repayments, that share holders claim.
        Your financial documents are encrypted in this browser and shared only with backers who sign your terms and
        whom you approve.
      </p>
      <div className="form-grid">
        <label className="form-group">
          Business name <input value={form.name} onChange={set("name")} maxLength={TERMS_LIMITS.name} />
        </label>
        <label className="form-group">
          One-line summary <input value={form.summary} onChange={set("summary")} maxLength={TERMS_LIMITS.summary} />
        </label>
        <label className="form-group">
          Goal (ADA) <input value={form.goal} onChange={set("goal")} inputMode="decimal" />
        </label>
        <label className="form-group">
          Minimum to succeed (ADA)
          <input value={form.minTarget} onChange={set("minTarget")} inputMode="decimal" placeholder={minHint} />
        </label>
        <label className="form-group">
          Share price (ADA) <input value={form.price} onChange={set("price")} inputMode="decimal" />
        </label>
        <label className="form-group">
          Open for (days, {days_(durations.min)} to {days_(durations.max)})
          <input value={form.days} onChange={set("days")} inputMode="decimal" />
        </label>
      </div>
      <h2 style={{ margin: "0.5rem 0 0" }}>What backers get back</h2>
      <div className="form-grid">
        <label className="form-group">
          Deal type
          <select value={form.dealType} onChange={set("dealType")}>
            <option value="revenue">Revenue share</option>
            <option value="instalments">Loan, repaid in equal instalments</option>
            <option value="interest_only">Loan, interest only, principal at the end</option>
            <option value="single">Loan, repaid in one payment at the end</option>
          </select>
        </label>
        {form.dealType === "revenue" ? (
          <>
            <label className="form-group">
              Revenue share (%) <input value={form.revenueSharePct} onChange={set("revenueSharePct")} inputMode="decimal" />
            </label>
            <label className="form-group">
              Cap (times the share price; blank for no cap)
              <input value={form.capMultiple} onChange={set("capMultiple")} inputMode="decimal" />
            </label>
          </>
        ) : (
          <>
            <label className="form-group">
              Interest rate (% a year, simple)
              <input value={form.annualRatePct} onChange={set("annualRatePct")} inputMode="decimal" />
            </label>
            <label className="form-group">
              Term (months) <input value={form.termMonths} onChange={set("termMonths")} inputMode="numeric" />
            </label>
          </>
        )}
        {form.dealType !== "single" && (
          <label className="form-group">
            {form.dealType === "revenue" ? "Payouts" : "Payments"}
            <select value={form.frequency} onChange={set("frequency")}>
              {(Object.keys(FREQUENCY_LABEL) as Frequency[]).map((f) => (
                <option key={f} value={f}>
                  {FREQUENCY_LABEL[f]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className={problem ? "error" : "muted"}>{preview}</p>
      {form.dealType !== "revenue" && (
        <p className="muted" style={{ fontSize: "0.82rem" }}>
          The total owed per share is recorded on chain: deposits can never go past it, and the raise shows as repaid
          once they reach it. Payments are counted from the raise deadline. Repayment: {REPAYMENT_LABEL[form.dealType]}.
        </p>
      )}
      <h2 style={{ margin: "0.5rem 0 0" }}>Showcase (public)</h2>
      <p className="muted" style={{ fontSize: "0.82rem" }}>
        Optional, and worth it: a logo, a cover photo, a few pictures and your links make the raise page yours. Everything
        here is public and is fixed by the terms hash on chain once the raise is created. Pictures are resized in this
        browser, which also removes hidden data such as a photo's location. Keep phone numbers and home addresses out of
        it; put them in the private documents instead.
      </p>
      <div className="form-grid">
        <label className="form-group">
          Logo (square works best)
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => setLogo(e.target.files?.[0] ?? null)} />
          <PickedPreview file={logo} round />
        </label>
        <label className="form-group">
          Cover photo (wide)
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => setCover(e.target.files?.[0] ?? null)} />
          <PickedPreview file={cover} />
        </label>
        <label className="form-group">
          Gallery (up to {GALLERY_MAX} pictures)
          <input
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={(e) => setGallery(Array.from(e.target.files ?? []).slice(0, GALLERY_MAX))}
          />
          <span className="picked-row">
            {gallery.map((g) => (
              <PickedPreview key={g.name + g.size} file={g} />
            ))}
          </span>
        </label>
        <label className="form-group">
          Location (city and region)
          <input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={LOCATION_MAX} />
        </label>
      </div>
      <label className="form-group">
        About the business
        <textarea value={about} onChange={(e) => setAbout(e.target.value)} rows={4} maxLength={ABOUT_MAX} />
      </label>
      <div className="form-grid">
        {LINK_KINDS.map((k) => (
          <label key={k} className="form-group">
            {LINK_LABEL[k]}
            <input
              value={links[k]}
              onChange={(e) => setLinks({ ...links, [k]: e.target.value })}
              placeholder={k === "website" ? "https://" : `https://${k === "x" ? "x" : k}.com/...`}
              inputMode="url"
            />
          </label>
        ))}
      </div>
      {linkIssue && <p className="error">{linkIssue}</p>}
      <label className="form-group">
        Offering terms (public)
        <textarea value={form.terms} onChange={set("terms")} rows={6} maxLength={TERMS_LIMITS.terms} />
      </label>
      <label className="form-group">
        Confidentiality terms backers sign before seeing documents
        <textarea
          value={form.confidentiality}
          onChange={set("confidentiality")}
          rows={4}
          maxLength={TERMS_LIMITS.confidentiality}
        />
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
