#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
COMPOSE="${COMPOSE:-docker-compose}"
ACTIVE_FILE="$ROOT/deploy/active-upstream.conf"
LOCK_DIR="$ROOT/deploy/.update.lock"
WAIT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-90}"

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "Another deployment appears to be running ($LOCK_DIR exists)." >&2
  exit 1
fi
cleanup() { rmdir "$LOCK_DIR" 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if grep -q 'auth-blue:3000' "$ACTIVE_FILE"; then
  active=auth-blue
  target=auth-green
else
  active=auth-green
  target=auth-blue
fi

echo "Active slot: $active"
echo "Building inactive slot: $target"
$COMPOSE -f docker-compose.yml build "$target"
$COMPOSE -f docker-compose.yml up -d "$target"

echo "Waiting for $target to become healthy..."
elapsed=0
until $COMPOSE -f docker-compose.yml exec -T proxy wget -qO- "http://$target:3000/healthz" >/dev/null 2>&1; do
  if [ "$elapsed" -ge "$WAIT_SECONDS" ]; then
    echo "Health check failed; leaving $active serving traffic." >&2
    exit 1
  fi
  sleep 2
  elapsed=$((elapsed + 2))
done

backup="$ACTIVE_FILE.previous"
tmp="$ACTIVE_FILE.next"
cp "$ACTIVE_FILE" "$backup"
cat > "$tmp" <<EOF
upstream auth_backend {
    zone auth_backend 64k;
    resolver 127.0.0.11 valid=10s ipv6=off;
    resolver_timeout 5s;
    server $target:3000 resolve;
}
EOF
mv "$tmp" "$ACTIVE_FILE"

if ! $COMPOSE -f docker-compose.yml exec -T proxy nginx -t; then
  cp "$backup" "$ACTIVE_FILE"
  $COMPOSE -f docker-compose.yml exec -T proxy nginx -s reload || true
  echo "New proxy configuration was invalid; restored previous upstream." >&2
  exit 1
fi

if ! $COMPOSE -f docker-compose.yml exec -T proxy nginx -s reload; then
  cp "$backup" "$ACTIVE_FILE"
  $COMPOSE -f docker-compose.yml exec -T proxy nginx -s reload || true
  echo "Proxy reload failed; restored previous upstream." >&2
  exit 1
fi

echo "Traffic switched to $target. Allowing existing proxy connections to drain..."
sleep 3
$COMPOSE -f docker-compose.yml stop -t 30 "$active"
echo "$target is now active. Previous slot $active is stopped and available for rollback."
