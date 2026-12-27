#!/bin/sh
# Bring the ledger's channel and chaincode back to what scripts/ledger-setup.sh created (INT-ANCHOR-01).
# Runs as the one-shot ledger-init service on every ./kuber up, inside hyperledger/fabric-tools, with
# ~/.kuber/fabric at /work. The identities, genesis block and chaincode package live in that folder, so
# when the ledger's Docker volumes are removed this rejoins the orderer and peer to channel "kuber" and
# installs, approves and commits the same kuber-anchor package. Every step checks before it acts.
set -eu
ORG=/work/organizations
ORD="$ORG/ordererOrganizations/kuber.ledger/orderers/orderer.kuber.ledger"
PEER="$ORG/peerOrganizations/org1.kuber.ledger/peers/peer0.org1.kuber.ledger"
ORDERER_CA="$ORD/msp/tlscacerts/tlsca.kuber.ledger-cert.pem"
export CORE_PEER_TLS_ENABLED=true CORE_PEER_LOCALMSPID=KuberMSP \
  CORE_PEER_MSPCONFIGPATH="$ORG/peerOrganizations/org1.kuber.ledger/users/Admin@org1.kuber.ledger/msp" \
  CORE_PEER_TLS_ROOTCERT_FILE="$PEER/tls/ca.crt" CORE_PEER_ADDRESS=peer0.org1.kuber.ledger:7051

for f in /work/kuber.block /work/cc/kuber-anchor.tgz "$ORD/tls/server.crt" "$PEER/tls/ca.crt"; do
  [ -f "$f" ] || { echo "ledger-init: $f is missing; run scripts/ledger-setup.sh"; exit 1; }
done

# Retry a command up to 60 times, 2 s apart (the orderer and peer may still be starting).
retry() { n=0; until "$@" >/tmp/out 2>&1; do n=$((n + 1)); [ "$n" -ge 60 ] && { cat /tmp/out; return 1; }; sleep 2; done; }

osn() { osnadmin channel "$@" -o orderer.kuber.ledger:7053 --ca-file "$ORD/tls/ca.crt" --client-cert "$ORD/tls/server.crt" --client-key "$ORD/tls/server.key"; }
join_orderer() { osn join --channelID kuber --config-block /work/kuber.block >/tmp/join 2>&1 || grep -q "already exists" /tmp/join; }

retry osn list
if ! osn list 2>/dev/null | grep -q '"name": *"kuber"'; then
  echo "ledger-init: joining the orderer to channel kuber"
  retry join_orderer
fi
if ! peer channel getinfo -c kuber >/dev/null 2>&1; then
  echo "ledger-init: joining the peer to channel kuber"
  retry peer channel join -b /work/kuber.block
fi

PKG=$(peer lifecycle chaincode calculatepackageid /work/cc/kuber-anchor.tgz | tr -d '\r\n')
if ! peer lifecycle chaincode queryinstalled 2>/dev/null | grep -q "$PKG"; then
  echo "ledger-init: installing $PKG"
  retry peer lifecycle chaincode install /work/cc/kuber-anchor.tgz
fi
if ! peer lifecycle chaincode querycommitted -C kuber -n kuber-anchor >/dev/null 2>&1; then
  echo "ledger-init: approving and committing kuber-anchor"
  retry peer lifecycle chaincode approveformyorg -o orderer.kuber.ledger:7050 --tls --cafile "$ORDERER_CA" \
    --channelID kuber --name kuber-anchor --version 1.0 --package-id "$PKG" --sequence 1
  retry peer lifecycle chaincode commit -o orderer.kuber.ledger:7050 --tls --cafile "$ORDERER_CA" \
    --channelID kuber --name kuber-anchor --version 1.0 --sequence 1 \
    --peerAddresses peer0.org1.kuber.ledger:7051 --tlsRootCertFiles "$PEER/tls/ca.crt"
fi
retry peer chaincode query -C kuber -n kuber-anchor -c '{"Args":["GetHeadSeq","ledger-init","ledger-init"]}'
echo "ledger-init: channel kuber and chaincode $PKG are ready"
