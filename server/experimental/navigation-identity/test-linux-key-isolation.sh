#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ] || [ "${NAVIGATION_LAB_IS_DISPOSABLE:-}" != yes ]; then
  echo "Run as root only on an explicitly disposable Linux lab host." >&2
  exit 2
fi
: "${NAVIGATION_AUTHORITY_PRIVATE_KEY:?Set authority service credential path}"
: "${NAVIGATION_ISSUER_PRIVATE_KEY:?Set issuer service credential path}"
: "${NAVIGATION_WORKER_PRIVATE_KEY:?Set worker TLS credential path}"
: "${NAVIGATION_BROWSER_PRIVATE_KEY:?Set browser ingress TLS credential path}"
: "${NAVIGATION_AUTHORITY_PUBLIC_KEY:?Set authority public key path}"
: "${NAVIGATION_ISSUER_PUBLIC_KEY:?Set issuer public key path}"

ids="$(id -u nav-auth) $(id -u nav-browser) $(id -u nav-issuer) $(id -u nav-worker) $(id -u nav-crm)"
if [ "$(printf '%s\n' $ids | sort -u | wc -l)" -ne 5 ]; then
  echo "Service identities must be distinct." >&2
  exit 1
fi

can_read() { runuser -u "$1" -- test -r "$2"; }
must_read() { if ! can_read "$1" "$2"; then echo "$1 cannot read its required key" >&2; exit 1; fi; }
must_not_read() { if can_read "$1" "$2"; then echo "$1 can read an unauthorized private key" >&2; exit 1; fi; }
must_read nav-auth "$NAVIGATION_AUTHORITY_PRIVATE_KEY"
must_read nav-issuer "$NAVIGATION_ISSUER_PRIVATE_KEY"
must_read nav-worker "$NAVIGATION_WORKER_PRIVATE_KEY"
must_read nav-browser "$NAVIGATION_BROWSER_PRIVATE_KEY"
for user in nav-crm nav-browser nav-issuer nav-worker; do must_not_read "$user" "$NAVIGATION_AUTHORITY_PRIVATE_KEY"; done
for user in nav-crm nav-browser nav-auth nav-worker; do must_not_read "$user" "$NAVIGATION_ISSUER_PRIVATE_KEY"; done
for user in nav-crm nav-browser nav-auth nav-issuer; do must_not_read "$user" "$NAVIGATION_WORKER_PRIVATE_KEY"; done
for user in nav-crm nav-auth nav-issuer nav-worker; do must_not_read "$user" "$NAVIGATION_BROWSER_PRIVATE_KEY"; done
must_read nav-issuer "$NAVIGATION_AUTHORITY_PUBLIC_KEY"
must_read nav-worker "$NAVIGATION_ISSUER_PUBLIC_KEY"
echo "Separate-user private and public key access checks passed."
