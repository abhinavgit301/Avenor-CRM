#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ] || [ "${NAVIGATION_LAB_IS_DISPOSABLE:-}" != yes ] \
  || [ "${NAVIGATION_LAB_NETWORK_IS_ISOLATED:-}" != yes ] || [ ! -f /.dockerenv ]; then
  echo "Run only as root in an explicitly disposable container with its own network namespace." >&2
  exit 2
fi
: "${NAVIGATION_LAB_SERVER_DIR:?Set the mounted server directory}"
lab=/tmp/navigation-isolation-lab
if [ -e "$lab" ]; then echo "Lab directory already exists; use a fresh container." >&2; exit 2; fi
mkdir -m 755 "$lab"
for user in nav-crm nav-worker nav-issuer nav-auth nav-browser; do
  if id "$user" >/dev/null 2>&1; then echo "Lab identity already exists: $user" >&2; exit 2; fi
  useradd --system --no-create-home --shell /usr/sbin/nologin "$user"
done

for user in nav-worker nav-issuer nav-auth nav-browser; do
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$lab/$user.key" 2>/dev/null
  chown "$user:$user" "$lab/$user.key"
  chmod 600 "$lab/$user.key"
done
openssl pkey -in "$lab/nav-auth.key" -pubout -out "$lab/authority.pub" 2>/dev/null
openssl pkey -in "$lab/nav-issuer.key" -pubout -out "$lab/issuer.pub" 2>/dev/null
openssl req -new -x509 -key "$lab/nav-worker.key" -out "$lab/worker.crt" -days 1 \
  -subj '/CN=disposable-navigation-worker' -addext 'subjectAltName=IP:127.0.0.1' 2>/dev/null
chmod 644 "$lab/authority.pub" "$lab/issuer.pub" "$lab/worker.crt"
export NAVIGATION_AUTHORITY_PRIVATE_KEY="$lab/nav-auth.key"
export NAVIGATION_ISSUER_PRIVATE_KEY="$lab/nav-issuer.key"
export NAVIGATION_WORKER_PRIVATE_KEY="$lab/nav-worker.key"
export NAVIGATION_BROWSER_PRIVATE_KEY="$lab/nav-browser.key"
export NAVIGATION_AUTHORITY_PUBLIC_KEY="$lab/authority.pub"
export NAVIGATION_ISSUER_PUBLIC_KEY="$lab/issuer.pub"
sh "$NAVIGATION_LAB_SERVER_DIR/experimental/navigation-identity/test-linux-key-isolation.sh"

export NAVIGATION_WORKER_DATABASE_URL=postgresql://unavailable:unavailable@127.0.0.1:1/unavailable
export NAVIGATION_WORKER_AUTHORITY_PATH="$lab/unused-authority"
export NAVIGATION_WORKER_TLS_KEY="$lab/nav-worker.key"
export NAVIGATION_WORKER_TLS_CERT="$lab/worker.crt"
export NAVIGATION_WORKER_TLS_CA="$lab/worker.crt"
export NAVIGATION_WORKER_CLIENT_SHA256=0000000000000000000000000000000000000000000000000000000000000000
export NAVIGATION_WORKER_PORT=38444
export NAVIGATION_WORKER_IDENTITY_PUBLIC_KEY="$lab/issuer.pub"
export NAVIGATION_WORKER_IDENTITY_KEY_ID=lab
export NAVIGATION_WORKER_IDENTITY_ISSUER=disposable-issuer
export NAVIGATION_WORKER_IDENTITY_AUDIENCE=disposable-worker
export NAVIGATION_SESSION_ISSUER=disposable-ingress
export NAVIGATION_WORKER_BROWSER_PORT=38443
export NAVIGATION_WORKER_BROWSER_ORIGIN=https://127.0.0.1:38443
export NAVIGATION_WORKER_BROWSER_ALLOWED_ORIGIN=https://crm.example.test
export NAVIGATION_WORKER_BROWSER_BIND_ADDRESS=127.0.0.1
export NAVIGATION_LAB_WORKER_PORT=38443
export NAVIGATION_LAB_WORKER_CA="$lab/worker.crt"
export NAVIGATION_LAB_BROWSER_ORIGIN="$NAVIGATION_WORKER_BROWSER_ALLOWED_ORIGIN"
worker="$NAVIGATION_LAB_SERVER_DIR/experimental/navigation-worker/start.js"
pid=
crm_pid=
stop_worker() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; pid=; fi
}
cleanup() {
  stop_worker
  if [ -n "$crm_pid" ]; then kill "$crm_pid" 2>/dev/null || true; wait "$crm_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
start_worker() {
  setpriv --reuid=nav-worker --regid=nav-worker --init-groups node "$worker" >"$lab/worker.log" 2>&1 &
  pid=$!
  count=0
  until grep -q '^READY ' "$lab/worker.log"; do
    if ! kill -0 "$pid" 2>/dev/null || [ "$count" -ge 50 ]; then cat "$lab/worker.log" >&2; exit 1; fi
    count=$((count + 1))
    sleep 0.1
  done
  [ "$(ps -o uid= -p "$pid" | tr -d ' ')" = "$(id -u nav-worker)" ]
}
start_worker
sh "$NAVIGATION_LAB_SERVER_DIR/experimental/navigation-identity/test-linux-worker-firewall.sh"
(
  cd "$NAVIGATION_LAB_SERVER_DIR"
  exec setpriv --reuid=nav-crm --regid=nav-crm --init-groups env -i PATH="$PATH" \
    DATABASE_URL=postgresql://unavailable:unavailable@127.0.0.1:1/unavailable \
    node --input-type=module -e "import app from './src/app.js'; app.listen(38445, '127.0.0.1', () => console.log('READY'));"
) >"$lab/crm.log" 2>&1 &
crm_pid=$!
count=0
until grep -q '^READY' "$lab/crm.log"; do
  if ! kill -0 "$crm_pid" 2>/dev/null || [ "$count" -ge 600 ]; then
    echo "CRM application failed to start within the lab timeout." >&2
    cat "$lab/crm.log" >&2
    exit 1
  fi
  count=$((count + 1))
  sleep 0.1
done
crm_uid="$(ps -o uid= -p "$crm_pid" | tr -d ' ')"
if [ "$crm_uid" != "$(id -u nav-crm)" ]; then
  echo "CRM process UID mismatch: ${crm_uid:-missing}" >&2
  cat "$lab/crm.log" >&2
  exit 1
fi
for route in /navigation/challenge /navigation/prove /api/v1/navigation/challenge /api/v1/navigation/prove; do
  code="$(curl --silent --show-error --noproxy '*' --output /dev/null --write-out '%{http_code}' \
    --header 'Content-Type: application/json' --data '{}' "http://127.0.0.1:38445$route")"
  if [ "$code" != 404 ]; then echo "Unexpected CRM route status: $route $code" >&2; exit 1; fi
done
echo "The lab CRM application does not route worker challenge or proof requests."
stop_worker
start_worker
curl --silent --show-error --noproxy '*' --cacert "$lab/worker.crt" \
  --output /dev/null "https://127.0.0.1:38443/"
stop_worker
if NAVIGATION_WORKER_TLS_KEY="$lab/missing.key" setpriv --reuid=nav-worker --regid=nav-worker \
  --init-groups node "$worker" >"$lab/missing.log" 2>&1; then
  echo "Worker unexpectedly started without its private key." >&2
  exit 1
fi
grep -q 'Navigation worker failed to start:' "$lab/missing.log"
echo "Direct worker process restart and missing-credential checks passed; systemd was not tested."
