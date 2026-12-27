package main

import (
	"log"
	"os"

	"github.com/hyperledger/fabric-chaincode-go/shim"
	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

// Runs as an external chaincode service (chaincode-as-a-service): the peer connects to
// CHAINCODE_SERVER_ADDRESS, and CHAINCODE_ID is the package id the peer installed.
func main() {
	cc, err := contractapi.NewChaincode(&AnchorContract{})
	if err != nil {
		log.Fatalf("creating kuber-anchor chaincode: %v", err)
	}
	cc.Info.Title = "kuber-anchor"
	cc.Info.Version = "1.1.0"
	addr, id := os.Getenv("CHAINCODE_SERVER_ADDRESS"), os.Getenv("CHAINCODE_ID")
	if addr == "" || id == "" {
		log.Fatal("CHAINCODE_SERVER_ADDRESS and CHAINCODE_ID are required")
	}
	server := &shim.ChaincodeServer{CCID: id, Address: addr, CC: cc, TLSProps: shim.TLSProperties{Disabled: true}}
	if err := server.Start(); err != nil {
		log.Fatalf("starting kuber-anchor chaincode server: %v", err)
	}
}
