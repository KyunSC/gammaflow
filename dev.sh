#!/usr/bin/env bash
# Runs the Spring Boot API (port 8080) and the Next.js frontend (port 3000) together.
# The frontend proxies /api/* to API_URL, which defaults to the local backend here
# and in next.config.mjs (its rewrites can't send the X-Api-Key the Render deployment
# requires, so there is no Render fallback). Ctrl-C stops both.
# Market data (Yahoo, Databento, ThetaData) can't be redistributed, so only local
# runs use it: GAMMAFLOW_DATA=real makes the frontend proxy /api/* to the backend
# instead of serving synthetic data (frontend/lib/dataSource.mjs; a hosted build
# refuses it). TICK_PROFILE_ENABLED turns on the backend's licensed tick profiles
# and NEXT_PUBLIC_TICK_SOURCE=real makes the chart use them instead of simulated prints.
set -eu
cd "$(dirname "$0")"

trap 'trap - INT TERM EXIT; kill 0' INT TERM EXIT

# Read SUPABASE_PASSWORD from the repo-root .env with shell semantics (quotes,
# escapes) and hand it to Spring as a real env var. spring-dotenv's parser can
# read quoted/escaped values differently from the shell. Only this one key is
# exported, so other .env entries (e.g. API_URL) don't change dev.sh behaviour.
if [ -z "${SUPABASE_PASSWORD:-}" ] && [ -f .env ]; then
  SUPABASE_PASSWORD="$(set +u; set -a; . ./.env >/dev/null 2>&1; printf '%s' "${SUPABASE_PASSWORD:-}")"
  [ -n "$SUPABASE_PASSWORD" ] && export SUPABASE_PASSWORD
fi

# Same for LSE_API_KEY (London Strategic Edge, crypto bars): Spring runs from
# API_Server/, so it never sees the repo-root .env on its own. Unset -> crypto
# charts stay empty.
if [ -z "${LSE_API_KEY:-}" ] && [ -f .env ]; then
  LSE_API_KEY="$(set +u; set -a; . ./.env >/dev/null 2>&1; printf '%s' "${LSE_API_KEY:-}")"
  [ -n "$LSE_API_KEY" ] && export LSE_API_KEY
fi

# Local runs must not write to the shared database: the ingestion and GEX
# schedulers stay off unless explicitly enabled, and the JVM runs in UTC so a
# deliberately enabled run stamps bars the same way the Render instance does.
(cd API_Server && TICK_PROFILE_ENABLED=true \
  APP_SCHEDULER_INGESTION_ENABLED="${APP_SCHEDULER_INGESTION_ENABLED:-false}" \
  APP_SCHEDULER_GEX_ENABLED="${APP_SCHEDULER_GEX_ENABLED:-false}" \
  JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Duser.timezone=UTC" \
  ./mvnw spring-boot:run) &
(cd frontend && GAMMAFLOW_DATA=real API_URL="${API_URL:-http://localhost:8080}" NEXT_PUBLIC_TICK_SOURCE=real npm run dev) &
wait
