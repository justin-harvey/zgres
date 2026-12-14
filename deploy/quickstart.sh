#!/usr/bin/env bash
# Zettel-Gress quick start: clean clone to a working recall on a CPU box.
#
#   deploy/quickstart.sh            build the image here, start everything, smoke test
#   ZG_IMAGE=ghcr.io/justin-harvey/zgres:0.1.0 deploy/quickstart.sh   use a published image
#
# Needs Docker with Compose v2, curl and openssl. The first run downloads
# about 2.6 GB of models into the shared `zgres_models` volume, so allow
# 10 to 60 minutes; later runs start in seconds.
#
# Writes deploy/.env (database passwords, the API key hash) and
# deploy/.quickstart.env (a demo tenant id and its bearer token, mode 600).
# Both are gitignored. Re-running keeps existing values.
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
QS_FILE=.quickstart.env
COMPOSE=(docker compose --env-file "$ENV_FILE" --profile app)

secret() { openssl rand -hex 24; }
has_var() { grep -qE "^$1=.+" "$ENV_FILE" 2>/dev/null; }
set_var() {
  if grep -qE "^$1=" "$ENV_FILE" 2>/dev/null; then
    sed -i.bak "s|^$1=.*|$1=$2|" "$ENV_FILE" && rm -f "$ENV_FILE.bak"
  else
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}
step() { printf '\n== %s\n' "$*"; }

step "1/5 configuration (deploy/$ENV_FILE)"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
for v in POSTGRES_PASSWORD ZG_API_DB_PASSWORD ZG_WORKER_DB_PASSWORD; do
  has_var "$v" || set_var "$v" "$(secret)"
done
has_var ZG_DB_PORT || set_var ZG_DB_PORT 5432

IMAGE="${ZG_IMAGE:-zgres:local}"
step "2/5 image ($IMAGE)"
# Plain docker here: compose would insist on ZG_API_KEYS, which step 3 makes.
if [ -n "${ZG_IMAGE:-}" ]; then
  set_var ZG_IMAGE "$ZG_IMAGE"
  docker pull "$IMAGE"
else
  docker build -f Dockerfile -t "$IMAGE" ..
fi

step "3/5 demo tenant and API key"
if [ -f "$QS_FILE" ] && has_var ZG_API_KEYS; then
  echo "keeping the existing key in $QS_FILE"
else
  TENANT="$(docker run --rm --entrypoint node "$IMAGE" -e 'console.log(crypto.randomUUID())')"
  KEY_OUT="$(docker run --rm "$IMAGE" scripts/api-key.ts "$TENANT" quickstart --admin)"
  # [^:]* stops at the label's colon; the entry itself contains colons.
  TOKEN="$(sed -n 's/^token[^:]*: *//p' <<<"$KEY_OUT")"
  ENTRY="$(sed -n 's/^ZG_API_KEYS entry[^:]*: *//p' <<<"$KEY_OUT")"
  if [ -z "$TOKEN" ] || [ -z "$ENTRY" ]; then
    echo "could not read the key from scripts/api-key.ts output" >&2
    exit 1
  fi
  set_var ZG_API_KEYS "$ENTRY"
  umask 077
  printf 'ZG_TENANT=%s\nZG_TOKEN=%s\n' "$TENANT" "$TOKEN" >"$QS_FILE"
fi
# shellcheck disable=SC1090
source "$QS_FILE"
# shellcheck disable=SC1090
source <(grep -E '^ZG_(API|MCP)_PORT=' "$ENV_FILE" || true)
API="http://127.0.0.1:${ZG_API_PORT:-8787}"
MCP="http://127.0.0.1:${ZG_MCP_PORT:-8788}/mcp"

step "4/5 start (first run downloads the models; this waits for health)"
# The worker serves no HTTP, so it has no healthcheck to wait on.
"${COMPOSE[@]}" up -d --wait --wait-timeout 3600 zettel-api zettel-mcp
"${COMPOSE[@]}" up -d zettel-worker

step "5/5 smoke test: ingest two notes, then recall"
AUTH=(-H "authorization: Bearer $ZG_TOKEN" -H "content-type: application/json")
curl -fsS "${AUTH[@]}" "$API/v1/memories/ingest" \
  -d '{"content":"The quickstart demo cluster takes nightly backups at 02:00 UTC."}' >/dev/null
curl -fsS "${AUTH[@]}" "$API/v1/memories/ingest" \
  -d '{"content":"Quickstart demo backups are kept for thirty days."}' >/dev/null
echo "recall (CPU synthesis can take 30 s or more):"
OUT="$(curl -fsSN --max-time 600 "${AUTH[@]}" "$API/v1/memories/recall" \
  -d '{"query":"When does the quickstart demo cluster take backups, and how long are they kept?","token_budget":600}')"
printf '%s\n' "$OUT" | sed -n 's/^data: {"token":"\(.*\)"}$/\1/p' | tr -d '\n' | sed 's/\\n/\n/g; s/\\"/"/g'
FINISH="$(grep -o '"finish_reason":"[a-z_]*"' <<<"$OUT" | cut -d'"' -f4)"
printf '\n[finish_reason: %s]\n' "$FINISH"
if [ "$FINISH" != stop ]; then
  echo "smoke test failed: expected finish_reason stop" >&2
  exit 1
fi

cat <<EOF

Zettel-Gress is running.
  REST API   $API   (README: API reference)
  MCP        $MCP   (Streamable HTTP)
  tenant     $ZG_TENANT
  token      in deploy/$QS_FILE (admin-scoped demo key; make per-user keys with scripts/api-key.ts)

Claude Code:
  claude mcp add --transport http zettel-gress $MCP --header "Authorization: Bearer \$ZG_TOKEN"
  (after: source deploy/$QS_FILE)

Stop: docker compose -f deploy/docker-compose.yml --profile app down   (data and models stay in volumes)
Avoid 'down -v': it also deletes the shared zgres_models volume (a 2.6 GB re-download).
EOF
