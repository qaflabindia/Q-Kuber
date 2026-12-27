// Kuber anchor chaincode (INT-ANCHOR-01; GASTI agent trust receipts in gasti.go).
//
// Records Merkle roots over Kuber's event-chain heads. Per (namespace, tenant) the anchors form one
// gap-free chain enforced here, on the ledger: anchor seq must be head+1 and name the head's root as
// its prevRoot (64 zeros for the first). An anchor is never overwritten. Only salted hashes are
// stored: no business data reaches the peers.
package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

const genesisRoot = "0000000000000000000000000000000000000000000000000000000000000000"

var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Anchor is one recorded batch root.
type Anchor struct {
	Namespace string `json:"namespace"`
	TenantID  string `json:"tenantId"`
	Seq       int    `json:"seq"`
	Root      string `json:"root"`
	PrevRoot  string `json:"prevRoot"`
	LeafCount int    `json:"leafCount"`
	TxID      string `json:"txId"`
	Timestamp string `json:"timestamp"`
	Submitter string `json:"submitter"`
}

type head struct {
	Seq  int    `json:"seq"`
	Root string `json:"root"`
}

// AnchorContract is the kuber-anchor smart contract.
type AnchorContract struct {
	contractapi.Contract
}

func anchorKey(ctx contractapi.TransactionContextInterface, ns, tenant string, seq int) (string, error) {
	return ctx.GetStub().CreateCompositeKey("anchor", []string{ns, tenant, fmt.Sprintf("%012d", seq)})
}

func headKey(ctx contractapi.TransactionContextInterface, ns, tenant string) (string, error) {
	return ctx.GetStub().CreateCompositeKey("head", []string{ns, tenant})
}

func readHead(ctx contractapi.TransactionContextInterface, ns, tenant string) (*head, error) {
	k, err := headKey(ctx, ns, tenant)
	if err != nil {
		return nil, err
	}
	b, err := ctx.GetStub().GetState(k)
	if err != nil || b == nil {
		return nil, err
	}
	var h head
	if err := json.Unmarshal(b, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

// RecordAnchor appends the next anchor of a tenant's chain.
func (c *AnchorContract) RecordAnchor(ctx contractapi.TransactionContextInterface,
	namespace string, tenantID string, seqStr string, root string, prevRoot string, leafCountStr string) error {
	if namespace == "" || tenantID == "" {
		return fmt.Errorf("namespace and tenantId are required")
	}
	seq, err := strconv.Atoi(seqStr)
	if err != nil || seq < 1 {
		return fmt.Errorf("seq must be a positive integer")
	}
	leafCount, err := strconv.Atoi(leafCountStr)
	if err != nil || leafCount < 1 {
		return fmt.Errorf("leafCount must be a positive integer")
	}
	if !hex64.MatchString(root) || !hex64.MatchString(prevRoot) {
		return fmt.Errorf("root and prevRoot must be 64 lowercase hex characters")
	}
	h, err := readHead(ctx, namespace, tenantID)
	if err != nil {
		return err
	}
	expected, expectedPrev := 1, genesisRoot
	if h != nil {
		expected, expectedPrev = h.Seq+1, h.Root
	}
	if seq != expected {
		return fmt.Errorf("anchor %d is out of order: the ledger expects %d", seq, expected)
	}
	if prevRoot != expectedPrev {
		return fmt.Errorf("anchor %d does not extend the ledger's head root", seq)
	}
	ts, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return err
	}
	mspID, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return err
	}
	a := Anchor{
		Namespace: namespace, TenantID: tenantID, Seq: seq, Root: root, PrevRoot: prevRoot, LeafCount: leafCount,
		TxID:      ctx.GetStub().GetTxID(),
		Timestamp: time.Unix(ts.Seconds, int64(ts.Nanos)).UTC().Format(time.RFC3339Nano),
		Submitter: mspID,
	}
	ab, err := json.Marshal(a)
	if err != nil {
		return err
	}
	ak, err := anchorKey(ctx, namespace, tenantID, seq)
	if err != nil {
		return err
	}
	if err := ctx.GetStub().PutState(ak, ab); err != nil {
		return err
	}
	hb, err := json.Marshal(head{Seq: seq, Root: root})
	if err != nil {
		return err
	}
	hk, err := headKey(ctx, namespace, tenantID)
	if err != nil {
		return err
	}
	if err := ctx.GetStub().PutState(hk, hb); err != nil {
		return err
	}
	return ctx.GetStub().SetEvent("AnchorRecorded", ab)
}

// GetAnchor returns one anchor as JSON, or an empty string when there is none.
func (c *AnchorContract) GetAnchor(ctx contractapi.TransactionContextInterface, namespace string, tenantID string, seqStr string) (string, error) {
	seq, err := strconv.Atoi(seqStr)
	if err != nil || seq < 1 {
		return "", fmt.Errorf("seq must be a positive integer")
	}
	k, err := anchorKey(ctx, namespace, tenantID, seq)
	if err != nil {
		return "", err
	}
	b, err := ctx.GetStub().GetState(k)
	if err != nil || b == nil {
		return "", err
	}
	return string(b), nil
}

// GetHeadSeq returns the tenant's latest anchor sequence, "0" when none.
func (c *AnchorContract) GetHeadSeq(ctx contractapi.TransactionContextInterface, namespace string, tenantID string) (string, error) {
	h, err := readHead(ctx, namespace, tenantID)
	if err != nil {
		return "", err
	}
	if h == nil {
		return "0", nil
	}
	return strconv.Itoa(h.Seq), nil
}
