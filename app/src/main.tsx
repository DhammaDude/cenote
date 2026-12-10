import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./styles.css";

async function start() {
  const env = import.meta.env as Record<string, string | undefined>;
  // Local devnet only: two throwaway test wallets (a business and a backer).
  if (env.VITE_INDEXER_URL) {
    const { installDevWallet } = await import("./devWallet");
    const base = (url: string) => new URL(url, window.location.origin).toString();
    const admin = base(env.VITE_YACI_ADMIN_URL ?? "/yaci-admin/");
    installDevWallet(base(env.VITE_INDEXER_URL), admin, "A");
    installDevWallet(base(env.VITE_INDEXER_URL), admin, "B");
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
