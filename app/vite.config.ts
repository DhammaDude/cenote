import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import { blobStore } from "./server/blob-store";

// The deployment the app talks to: written by the off-chain `deploy` command
// (../off-chain/cenote.json). Public chain data only.
// CENOTE_DEPLOYMENT overrides the path, e.g. for a local devnet deployment.
const deploymentPath = process.env.CENOTE_DEPLOYMENT || resolve(__dirname, "..", "off-chain", "cenote.json");
const deployment = existsSync(deploymentPath)
  ? JSON.parse(readFileSync(deploymentPath, "utf-8"))
  : null;

/**
 * Serves the blob store at /api/blobs in `vite` (dev) and `vite preview`, so
 * the whole app runs with one command. It only ever holds public terms and
 * documents encrypted in the browser; see server/blob-store.ts.
 */
function blobs(): Plugin {
  const store = blobStore(resolve(__dirname, ".data", "blobs"));
  return {
    name: "cenote-blobs",
    configureServer(server) {
      server.middlewares.use("/api/blobs", store);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api/blobs", store);
    },
  };
}

// cenote-off-chain is linked from ../off-chain, so the polyfill shims injected
// into its dependencies must resolve to this app's copy.
const require = createRequire(import.meta.url);
const shim = (name: string) => require.resolve(`vite-plugin-node-polyfills/shims/${name}`);

export default defineConfig(({ command }) => ({
  resolve: {
    dedupe: ["@meshsdk/core", "react", "react-dom"],
    // Build only: the dev server's dependency pre-bundling resolves these
    // itself, and aliasing them there creates an import cycle.
    alias:
      command === "build"
        ? {
            "vite-plugin-node-polyfills/shims/buffer": shim("buffer"),
            "vite-plugin-node-polyfills/shims/global": shim("global"),
            "vite-plugin-node-polyfills/shims/process": shim("process"),
          }
        : ({} as Record<string, string>),
  },
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] }), blobs()],
  define: {
    __CENOTE_DEPLOYMENT__: JSON.stringify(deployment),
  },
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  server: {
    port: 5173,
    host: "127.0.0.1",
    // For a local Yaci devnet (VITE_INDEXER_URL=/yaci/api/v1/): same-origin
    // proxies to its indexer and faucet, so the browser needs no CORS.
    proxy: {
      "/yaci-admin": { target: "http://localhost:10000", rewrite: (p) => p.replace(/^\/yaci-admin/, "") },
      "/yaci": { target: "http://localhost:8080", rewrite: (p) => p.replace(/^\/yaci/, "") },
    },
  },
  preview: { port: 4173, host: "127.0.0.1" },
}));
