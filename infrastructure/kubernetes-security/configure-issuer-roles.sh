#!/usr/bin/env bash
set -euo pipefail

: "${BAO_ADDR:?Set the verified HTTPS origin of OpenBao}"
: "${BAO_CACERT:?Set the OpenBao HTTPS trust bundle}"
: "${HARNESS_IDENTITY_DOMAIN:?Set the internal Harness identity DNS suffix}"

if [[ $BAO_ADDR != https://* || ! $HARNESS_IDENTITY_DOMAIN =~ ^[a-z0-9][a-z0-9.-]*\.[a-z][a-z0-9-]+$ ]]; then
  printf '%s\n' 'Invalid HTTPS origin or identity domain.' >&2
  exit 1
fi

harness_mount=${HARNESS_PKI_MOUNT:-harness-intermediate}
design_mount=${DESIGN_PKI_MOUNT:-design-client-intermediate}
design_name=${DESIGN_PKI_COMMON_NAME:-design-client.internal}
for part in "$harness_mount" "$design_mount"; do
  [[ $part =~ ^[A-Za-z0-9_-]+$ ]] || exit 1
done
[[ $harness_mount != "$design_mount" && $design_name =~ ^[a-z0-9][a-z0-9.-]*\.[a-z][a-z0-9-]+$ ]] || exit 1

common=(
  allow_any_name=false allow_localhost=false allow_wildcard_certificates=false
  allow_glob_domains=false use_csr_common_name=false use_csr_sans=false enforce_hostnames=true
  key_usage=DigitalSignature
)

for role in harness-node-client harness-gateway-client harness-app-client; do
  bao write "$harness_mount/roles/$role" "${common[@]}" \
    allowed_domains="$HARNESS_IDENTITY_DOMAIN" allow_subdomains=true allow_ip_sans=false \
    key_type=ec key_bits=256 client_flag=true server_flag=false max_ttl=24h
done
bao write "$harness_mount/roles/harness-node-server" "${common[@]}" \
  allowed_domains="$HARNESS_IDENTITY_DOMAIN" allow_subdomains=true allow_ip_sans=false \
  key_type=ec key_bits=256 client_flag=false server_flag=true max_ttl=24h
bao write "$harness_mount/roles/harness-relay-server" "${common[@]}" \
  allowed_domains=127.0.0.1 allow_bare_domains=true allow_ip_sans=true allowed_ip_sans_cidr=127.0.0.1/32 \
  key_type=ec key_bits=256 client_flag=false server_flag=true max_ttl=24h

for spec in 'harness-cp-app-client|urn:cp-pairing:harness:*' 'harness-trading-app-client|urn:harness:instance:*'; do
  IFS='|' read -r role uri <<<"$spec"
  bao write "$harness_mount/roles/$role" "${common[@]}" \
    allowed_domains="$HARNESS_IDENTITY_DOMAIN" allow_subdomains=true allow_ip_sans=false allowed_uri_sans="$uri" \
    key_type=ec key_bits=256 client_flag=true server_flag=false max_ttl=24h
done

bao write "$harness_mount/roles/harness-app-compute-client" "${common[@]}" \
  allowed_domains="$HARNESS_IDENTITY_DOMAIN" allow_subdomains=true allow_ip_sans=false allowed_uri_sans='urn:harness:app-compute:*' \
  key_type=ed25519 client_flag=true server_flag=false max_ttl=168h

bao write "$design_mount/roles/design-client" "${common[@]}" \
  allowed_domains="$design_name" allow_bare_domains=true allow_subdomains=false \
  allow_ip_sans=false allowed_uri_sans='urn:mds:service:*' \
  key_type=ed25519 client_flag=true server_flag=false max_ttl=168h
