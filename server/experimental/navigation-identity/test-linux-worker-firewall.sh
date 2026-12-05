#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ] || [ "${NAVIGATION_LAB_IS_DISPOSABLE:-}" != yes ] \
  || [ "${NAVIGATION_LAB_NETWORK_IS_ISOLATED:-}" != yes ] || [ ! -f /.dockerenv ]; then
  echo "Run only in an explicitly disposable container with its own network namespace." >&2
  exit 2
fi
: "${NAVIGATION_LAB_WORKER_PORT:?Set the worker HTTPS port}"
: "${NAVIGATION_LAB_WORKER_CA:?Set the disposable worker certificate}"
: "${NAVIGATION_LAB_BROWSER_ORIGIN:?Set the allowed browser origin}"
case "$NAVIGATION_LAB_WORKER_PORT" in *[!0-9]*|'') exit 2 ;; esac
if [ "$NAVIGATION_LAB_WORKER_PORT" -lt 1024 ] || [ "$NAVIGATION_LAB_WORKER_PORT" -gt 65535 ]; then exit 2; fi

chain=NAVLAB_WORKER_TEST
output="$(mktemp)"
installed=no
created=no
cleanup() {
  if [ "$installed" = yes ]; then
    iptables -D INPUT -p tcp --dport "$NAVIGATION_LAB_WORKER_PORT" -j "$chain"
  fi
  if [ "$created" = yes ]; then
    iptables -F "$chain"
    iptables -X "$chain"
  fi
  rm -f "$output"
}
trap cleanup EXIT
iptables -N "$chain"
created=yes
iptables -A "$chain" -s 127.0.0.1/32 -j ACCEPT
iptables -A "$chain" -p tcp -j REJECT --reject-with tcp-reset
iptables -I INPUT 1 -p tcp --dport "$NAVIGATION_LAB_WORKER_PORT" -j "$chain"
installed=yes

url="https://127.0.0.1:$NAVIGATION_LAB_WORKER_PORT/navigation/challenge"
code="$(curl --silent --show-error --noproxy '*' --interface 127.0.0.1 --cacert "$NAVIGATION_LAB_WORKER_CA" \
  --output "$output" --write-out '%{http_code}' --header "Origin: $NAVIGATION_LAB_BROWSER_ORIGIN" \
  --header 'Content-Type: application/json' --data '{}' "$url")"
[ "$code" = 400 ]
grep -q '"outcome":"INVALID_REQUEST"' "$output"
code="$(curl --silent --show-error --noproxy '*' --interface 127.0.0.1 --cacert "$NAVIGATION_LAB_WORKER_CA" \
  --output "$output" --write-out '%{http_code}' --header 'Origin: https://unapproved.example.test' \
  --header 'Content-Type: application/json' --data '{}' "$url")"
[ "$code" = 403 ]
code="$(curl --silent --show-error --noproxy '*' --interface 127.0.0.1 --cacert "$NAVIGATION_LAB_WORKER_CA" \
  --output "$output" --write-out '%{http_code}' --header "Origin: $NAVIGATION_LAB_BROWSER_ORIGIN" \
  --header 'Host: 127.0.0.1:1' --header 'Content-Type: application/json' --data '{}' "$url")"
[ "$code" = 403 ]

status=0
curl --silent --show-error --noproxy '*' --interface 127.0.0.2 --cacert "$NAVIGATION_LAB_WORKER_CA" \
  --connect-timeout 3 --max-time 5 --output "$output" "$url" || status=$?
[ "$status" = 7 ]
status=0
curl --silent --show-error --noproxy '*' --interface 127.0.0.1 --connect-timeout 3 --max-time 5 \
  --output "$output" "$url" || status=$?
[ "$status" = 60 ]

ss -ltn | grep -F ":$NAVIGATION_LAB_WORKER_PORT "
iptables -L "$chain" -vxn | tee "$output"
awk '$1 + 0 > 0 && $0 ~ /ACCEPT/ { found = 1 } END { exit !found }' "$output"
awk '$1 + 0 > 0 && $0 ~ /REJECT/ { found = 1 } END { exit !found }' "$output"
echo "Disposable worker firewall and direct TLS checks passed."
