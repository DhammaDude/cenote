// Ported from Hearth (Anarchologic Labs, Crowd-Funding-D-App src/lib/toast.tsx).
import { createContext, useCallback, useContext, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ToastItem {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  message: string;
  txHash?: string;
  network?: string;
  duration?: number;
}

export type AddToastOptions = Omit<ToastItem, 'id'>;

interface ToastContextValue {
  addToast: (opts: AddToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const TOAST_ICONS: Record<ToastItem['type'], string> = {
  success: '✓',
  error: '✕',
  warning: '⚠',
  info: 'ℹ',
};

export function explorerTxUrl(network: string | undefined, txHash: string): string {
  if (network === 'mainnet') {
    return `https://cexplorer.io/tx/${txHash}`;
  }
  return `https://preprod.cexplorer.io/tx/${txHash}`;
}

function truncateHash(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 8)}\u2026${hash.slice(-8)}`;
}

export function TxHashDisplay({ hash, network }: { hash: string; network?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(hash).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <span className="tx-hash-display">
      <a
        className="mono-link"
        href={explorerTxUrl(network, hash)}
        target="_blank"
        rel="noopener noreferrer"
        title={hash}
      >
        {truncateHash(hash)}
      </a>
      <button
        type="button"
        className="copy-btn"
        onClick={copy}
        aria-label="Copy transaction hash"
        title="Copy full hash"
      >
        {copied ? '✓' : '⧉'}
      </button>
    </span>
  );
}

function Toast({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  return (
    <div className={`toast toast--${item.type}`} role="alert" aria-live="polite">
      <div className="toast__row">
        <span className="toast__icon" aria-hidden="true">{TOAST_ICONS[item.type]}</span>
        <span>{item.message}</span>
      </div>
      {item.txHash && (
        <TxHashDisplay hash={item.txHash} network={item.network} />
      )}
      <div className="toast__actions">
        <button
          className="toast__dismiss"
          type="button"
          aria-label="Dismiss"
          onClick={() => onDismiss(item.id)}
        >
          ✕
        </button>
      </div>
    </div>
  );
}

export function ToastContainer({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: string) => void }) {
  if (toasts.length === 0) return null;
  return createPortal(
    <div className="toast-stack">
      {toasts.map((item) => (
        <Toast key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>,
    document.body,
  );
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const addToast = useCallback((opts: AddToastOptions) => {
    const id = Math.random().toString(36).slice(2);
    const duration = opts.duration !== undefined
      ? opts.duration
      : opts.type === 'success' || opts.type === 'info'
        ? 7000
        : 0;

    setToasts((prev) => [...prev, { ...opts, id }]);

    if (duration > 0) {
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, duration);
    }
  }, []);

  return (
    <ToastContext.Provider value={{ addToast }}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
