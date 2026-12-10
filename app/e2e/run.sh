#!/usr/bin/env sh
# Real-browser end-to-end test of the Cenote app on a running local devnet.
# Called by devnet/scripts/devnet-test.sh while its throwaway devnet is up.
#
# 1. deploys Cenote to the devnet with a fresh throwaway key (in a temp dir, so
#    the committed preprod deployment files are never touched);
# 2. serves the app against that deployment on port 5174 with the devnet test
#    wallets (src/devWallet.ts);
# 3. drives headless Chromium through the whole flow (browser.e2e.mjs);
# 4. stops the app server and removes the temp dir, pass or fail.
#
# Skips (exit 0) when Playwright's Chromium is not installed, unless
# CARDANO_INIT_REQUIRE_DEVNET is set. Needs INDEXER_URL (the devnet's API).
set -eu
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OFF_CHAIN="$APP_DIR/../off-chain"
: "${INDEXER_URL:?INDEXER_URL must point at a running devnet}"
export YACI_ADMIN_URL="${YACI_ADMIN_URL:-http://localhost:10000}"

if ! (cd "$APP_DIR" && node -e "require('node:fs').accessSync(require('playwright').chromium.executablePath())") 2>/dev/null; then
  if [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
    echo "✗ Playwright Chromium missing: cd app && npx playwright install --with-deps chromium"
    exit 1
  fi
  echo "• Playwright Chromium not installed; skipping the browser test."
  echo "  Install it: cd app && npx playwright install --with-deps chromium"
  exit 0
fi

WORK="$(mktemp -d)"
VITE_PID=""
cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ -n "$VITE_PID" ]; then pkill -P "$VITE_PID" 2>/dev/null || true; kill "$VITE_PID" 2>/dev/null || true; fi
  if [ "$status" -ne 0 ] && [ -f "$WORK/vite.log" ]; then tail -n 30 "$WORK/vite.log"; fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT INT TERM

echo "Deploying Cenote to the devnet with a throwaway key ..."
MNEMONIC="$(cd "$OFF_CHAIN" && node -e "const { MeshWallet } = require('@meshsdk/core'); const b = MeshWallet.brew(); console.log(Array.isArray(b) ? b.join(' ') : b)")"
(cd "$WORK" && CARDANO_NETWORK=preprod MNEMONIC="$MNEMONIC" INDEXER_URL="$INDEXER_URL" \
  "$OFF_CHAIN/node_modules/.bin/tsx" "$OFF_CHAIN/src/cli.ts" deploy 300 wallet 0 60000)

echo "Serving the app on the devnet deployment (port 5174) ..."
cd "$APP_DIR"
CENOTE_DEPLOYMENT="$WORK/cenote.json" VITE_INDEXER_URL=/yaci/api/v1/ \
  ./node_modules/.bin/vite --host 127.0.0.1 --port 5174 --strictPort > "$WORK/vite.log" 2>&1 &
VITE_PID=$!

APP_URL=http://127.0.0.1:5174 node e2e/browser.e2e.mjs
