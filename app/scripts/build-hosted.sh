#!/usr/bin/env sh
# Build the app for the hosted site (Netlify): chain requests go through the
# site's own relay (/api/chain), which adds the provider key on the server.
# The key is blanked here so it can never be bundled into the page, and the
# build fails if it turns up in the output anyway.
set -e
cd "$(dirname "$0")/.."
VITE_PROVIDER_URL=/api/chain VITE_DEMETER_API_KEY= npx vite build
key=$(grep -E '^VITE_DEMETER_API_KEY=' .env.local 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d ' ')
if [ -n "$key" ] && grep -rqF "$key" dist; then
  echo "The provider key is in the build output. Not safe to deploy." >&2
  exit 1
fi
echo "Hosted build ready in app/dist (no provider key in the output)."
