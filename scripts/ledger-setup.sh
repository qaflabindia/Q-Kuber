#!/usr/bin/env bash
# Create the local Hyperledger Fabric ledger that anchors Kuber's audit trail (INT-ANCHOR-01), or bring an
# existing one up to date. Idempotent: every step checks before it acts, so it is safe to run again.
#
#   1. identities (cryptogen) and the channel genesis block, in ~/.kuber/fabric (never in the repository)
#   2. orderer and peer (docker-compose.ledger.yml), channel "kuber" joined on both
#   3. the kuber-anchor chaincode, installed as a chaincode service, approved and committed
#   4. the core's client identity, and ~/.kuber/fabric/anchor.env, after which ./kuber includes the ledger
#
# Then: ./kuber up -d --build   (the core starts anchoring; check with ./kuber run --rm tools anchor-status)
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${KUBER_HOME:-$HOME/.kuber}"
F="$DIR/fabric"
V="${FABRIC_VERSION:-2.5.10}"
[ -f "$DIR/secrets.env" ] || { echo "No secrets yet. Run: ./scripts/secure-setup.sh"; exit 1; }
export KUBER_HOME="$DIR" FABRIC_VERSION="$V"
mkdir -p "$F/cc" "$F/core/client"
TOOLS="hyperledger/fabric-tools:$V"
ORG=/work/organizations
ORD="$ORG/ordererOrganizations/kuber.ledger/orderers/orderer.kuber.ledger"
PEER="$ORG/peerOrganizations/org1.kuber.ledger/peers/peer0.org1.kuber.ledger"
ORDERER_CA="$ORD/msp/tlscacerts/tlsca.kuber.ledger-cert.pem"

# On the VM (KUBER_VM_PROJECT set) the stack runs through scripts/vm-compose.sh under its own project name.
if [ -n "${KUBER_VM_PROJECT:-}" ]; then
  # shellcheck source=vm-compose.sh
  . scripts/vm-compose.sh
  compose() { KUBER_LEDGER_SETUP=1 vm_compose "$@"; }
  NET="${KUBER_VM_PROJECT}_ledger"
else
  compose() { docker compose --env-file "$DIR/secrets.env" -f docker-compose.yml -f docker-compose.ledger.yml "$@"; }
  NET=kuber_ledger
fi
tools() { docker run --rm -v "$F:/work" -w /work "$TOOLS" "$@"; }
cli() {
  docker run --rm --network "$NET" -v "$F:/work" -w /work \
    -e CORE_PEER_TLS_ENABLED=true -e CORE_PEER_LOCALMSPID=KuberMSP \
    -e CORE_PEER_MSPCONFIGPATH="$ORG/peerOrganizations/org1.kuber.ledger/users/Admin@org1.kuber.ledger/msp" \
    -e CORE_PEER_TLS_ROOTCERT_FILE="$PEER/tls/ca.crt" -e CORE_PEER_ADDRESS=peer0.org1.kuber.ledger:7051 \
    "$TOOLS" "$@"
}
retry() { local n=0; until "$@" >/dev/null 2>&1; do n=$((n + 1)); [ "$n" -ge 30 ] && { "$@"; return 1; }; sleep 2; done; }

echo "1/4 identities and genesis block in $F"
cp ledger/network/crypto-config.yaml ledger/network/configtx.yaml "$F/"
[ -d "$F/organizations" ] || tools cryptogen generate --config=/work/crypto-config.yaml --output=/work/organizations
[ -f "$F/kuber.block" ] || tools env FABRIC_CFG_PATH=/work configtxgen -profile KuberChannel -outputBlock /work/kuber.block -channelID kuber

echo "2/4 orderer, peer and channel"
KUBER_ANCHOR_CHAINCODE_ID=pending compose up -d orderer peer
join_orderer() {
  out=$(cli osnadmin channel join --channelID kuber --config-block /work/kuber.block -o orderer.kuber.ledger:7053 \
    --ca-file "$ORD/tls/ca.crt" --client-cert "$ORD/tls/server.crt" --client-key "$ORD/tls/server.key" 2>&1) \
    || echo "$out" | grep -q "already exists"
}
retry join_orderer
cli peer channel getinfo -c kuber >/dev/null 2>&1 || retry cli peer channel join -b /work/kuber.block

echo "3/4 kuber-anchor chaincode"
if ! [ -f "$F/cc/kuber-anchor.tgz" ]; then
  tools sh -c 'cd /work/cc && printf "%s" "{\"address\":\"kuber-anchor:9999\",\"dial_timeout\":\"10s\",\"tls_required\":false}" > connection.json \
    && printf "%s" "{\"type\":\"ccaas\",\"label\":\"kuber-anchor_1.0\"}" > metadata.json \
    && tar czf code.tar.gz connection.json && tar czf kuber-anchor.tgz metadata.json code.tar.gz'
fi
PKG=$(tools peer lifecycle chaincode calculatepackageid /work/cc/kuber-anchor.tgz | tr -d '\r\n')
cli peer lifecycle chaincode queryinstalled 2>/dev/null | grep -q "$PKG" || retry cli peer lifecycle chaincode install /work/cc/kuber-anchor.tgz
printf 'KUBER_ANCHOR_CHAINCODE_ID=%s\n' "$PKG" > "$F/anchor.env.next"
KUBER_ANCHOR_CHAINCODE_ID="$PKG" compose up -d --build kuber-anchor
if ! cli peer lifecycle chaincode querycommitted -C kuber -n kuber-anchor >/dev/null 2>&1; then
  retry cli peer lifecycle chaincode approveformyorg -o orderer.kuber.ledger:7050 --tls --cafile "$ORDERER_CA" \
    --channelID kuber --name kuber-anchor --version 1.0 --package-id "$PKG" --sequence 1
  retry cli peer lifecycle chaincode commit -o orderer.kuber.ledger:7050 --tls --cafile "$ORDERER_CA" \
    --channelID kuber --name kuber-anchor --version 1.0 --sequence 1 \
    --peerAddresses peer0.org1.kuber.ledger:7051 --tlsRootCertFiles "$PEER/tls/ca.crt"
fi
retry cli peer chaincode query -C kuber -n kuber-anchor -c '{"Args":["GetHeadSeq","setup-check","setup-check"]}'

echo "4/4 core identity"
U="$F/organizations/peerOrganizations/org1.kuber.ledger/users/User1@org1.kuber.ledger/msp"
install -m 0644 "$U/signcerts/User1@org1.kuber.ledger-cert.pem" "$F/core/client/cert.pem"
install -m 0600 "$U/keystore/priv_sk" "$F/core/client/key.pem"
install -m 0644 "$F/organizations/peerOrganizations/org1.kuber.ledger/peers/peer0.org1.kuber.ledger/tls/ca.crt" "$F/core/peer-tls-ca.crt"
mv "$F/anchor.env.next" "$F/anchor.env"
echo "Ledger ready (chaincode $PKG). Start anchoring with: ./kuber up -d --build"
