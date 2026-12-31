#!/usr/bin/env bash
set -euo pipefail

config=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
image=${OPENBAO_TEST_IMAGE:-quay.io/openbao/openbao:2.7.4}
name=harness-m5-issuer-test-$(openssl rand -hex 5)
folder=$(mktemp -d /tmp/harness-m5-issuer-test.XXXXXX)
token=$(openssl rand -hex 32)
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf -- "$folder"
}
trap cleanup EXIT
docker run --rm --detach --network none --name "$name" --cap-drop ALL \
  --entrypoint bao "$image" server -dev-tls -dev-no-store-token \
  -dev-tls-cert-dir=/tmp -dev-listen-address=127.0.0.1:8200 -dev-root-token-id="$token" >/dev/null
for attempt in {1..15}; do
  ca=$(docker exec "$name" sh -c 'find /tmp -name "*ca*.pem" | head -1' 2>/dev/null || true)
  if [[ -n $ca ]]; then break; fi
  sleep .2
done
: "${ca:?OpenBao test server did not create its TLS CA}"
auth=(-e BAO_ADDR=https://127.0.0.1:8200 -e "BAO_CACERT=$ca")
operator() { docker exec "${auth[@]}" -e "BAO_TOKEN=$token" "$name" bao "$@"; }
copy() { docker cp "$1" "$name:$2"; }

operator secrets enable -path=fixture-root pki >/dev/null
operator write fixture-root/root/generate/internal common_name='M5 Test Root' ttl=8760h >/dev/null
for mount in harness-intermediate design-client-intermediate; do
  operator secrets enable -path="$mount" pki >/dev/null
  operator write -field=csr "$mount/intermediate/generate/internal" common_name="$mount" >"$folder/$mount.csr"
  copy "$folder/$mount.csr" /tmp/intermediate.csr
  operator write -field=certificate fixture-root/root/sign-intermediate csr=@/tmp/intermediate.csr ttl=720h >"$folder/$mount.pem"
  copy "$folder/$mount.pem" /tmp/intermediate.pem
  operator write "$mount/intermediate/set-signed" certificate=@/tmp/intermediate.pem >/dev/null
done
bao() { operator "$@"; }
BAO_ADDR=https://127.0.0.1:8200 BAO_CACERT="$ca" HARNESS_IDENTITY_DOMAIN=nodes.example.test \
  source "$config/configure-issuer-roles.sh" >/dev/null
for policy in issuer-policy design-issuer-policy; do
  copy "$config/$policy.hcl" "/tmp/$policy.hcl"
  operator policy write "$policy" "/tmp/$policy.hcl" >/dev/null
done
harness=$(operator token create -policy=issuer-policy -format=json | jq -er .auth.client_token)
design=$(operator token create -policy=design-issuer-policy -format=json | jq -er .auth.client_token)
sign() {
  local credential=$1
  shift
  docker exec "${auth[@]}" -e "BAO_TOKEN=$credential" "$name" bao write -field=certificate "$@"
}

openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -subj /CN=fixture -keyout "$folder/ec.key" -out "$folder/ec.csr" 2>/dev/null
openssl req -new -newkey ed25519 -noenc -subj /CN=fixture -keyout "$folder/ed.key" -out "$folder/ed.csr" 2>/dev/null
copy "$folder/ec.csr" /tmp/ec.csr
copy "$folder/ed.csr" /tmp/ed.csr
id=98c0bfe3-9800-4427-97a3-4f4d135e61de
cn=app-$id.nodes.example.test
check() {
  local credential=$1 mount=$2 role=$3 csr=$4 subject=$5 san=$6 usage=$7
  shift 7
  sign "$credential" "$mount/sign/$role" csr=@"$csr" common_name="$subject" ttl=2h "$@" >"$folder/leaf.pem"
  openssl x509 -in "$folder/leaf.pem" -noout -subject -nameopt RFC2253 -ext subjectAltName,extendedKeyUsage >"$folder/fields"
  rg -q -Fx "subject=CN=$subject" "$folder/fields"
  rg -q -Fx "    $san" "$folder/fields"
  rg -q -Fx "    TLS Web $usage Authentication" "$folder/fields"
  printf 'OK %s\n' "$role"
}
check "$harness" harness-intermediate harness-node-client /tmp/ec.csr "$cn" "DNS:$cn" Client alt_names="$cn"
check "$harness" harness-intermediate harness-gateway-client /tmp/ec.csr "$cn" "DNS:$cn" Client alt_names="$cn"
check "$harness" harness-intermediate harness-app-client /tmp/ec.csr "$cn" "DNS:$cn" Client alt_names="$cn"
check "$harness" harness-intermediate harness-node-server /tmp/ec.csr "$cn" "DNS:$cn" Server alt_names="$cn"
check "$harness" harness-intermediate harness-relay-server /tmp/ec.csr 127.0.0.1 'IP Address:127.0.0.1' Server ip_sans=127.0.0.1 exclude_cn_from_sans=true
check "$harness" harness-intermediate harness-cp-app-client /tmp/ec.csr "$cn" "URI:urn:cp-pairing:harness:$id" Client uri_sans="urn:cp-pairing:harness:$id" exclude_cn_from_sans=true
check "$harness" harness-intermediate harness-trading-app-client /tmp/ec.csr "$cn" "URI:urn:harness:instance:$id" Client uri_sans="urn:harness:instance:$id" exclude_cn_from_sans=true
check "$harness" harness-intermediate harness-app-compute-client /tmp/ed.csr "$cn" "URI:urn:harness:app-compute:$id" Client uri_sans="urn:harness:app-compute:$id" exclude_cn_from_sans=true
check "$design" design-client-intermediate design-client /tmp/ed.csr design-client.internal "URI:urn:mds:service:$id" Client uri_sans="urn:mds:service:$id" exclude_cn_from_sans=true

denied() {
  if sign "$@" >/dev/null 2>&1; then
    printf 'unexpected authorization\n' >&2
    exit 1
  fi
}
denied "$harness" harness-intermediate/sign/harness-relay-server csr=@/tmp/ec.csr common_name=127.0.0.1 ttl=2h ip_sans=192.0.2.5 exclude_cn_from_sans=true
denied "$harness" harness-intermediate/sign/harness-cp-app-client csr=@/tmp/ec.csr common_name="$cn" ttl=2h uri_sans="urn:harness:instance:$id" exclude_cn_from_sans=true
denied "$design" harness-intermediate/sign/harness-app-compute-client csr=@/tmp/ed.csr common_name="$cn" ttl=2h uri_sans="urn:harness:app-compute:$id" exclude_cn_from_sans=true
denied "$harness" design-client-intermediate/sign/design-client csr=@/tmp/ed.csr common_name=design-client.internal ttl=2h uri_sans="urn:mds:service:$id" exclude_cn_from_sans=true
printf 'OK rejected wrong relay IP, wrong role URI and cross-issuer access\n'
