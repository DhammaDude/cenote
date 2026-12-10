import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Self-hosted fonts and the Anarchologic Labs design system, as in Hearth.
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/space-grotesk/400.css";
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "./hearth.css";
import "./styles.css";

import { App } from "./App";
import { ToastProvider } from "./toast";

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
      <ToastProvider>
        <App />
      </ToastProvider>
    </StrictMode>,
  );
}

void start();
