// GASTI agent trust receipts (Governed Autonomous State Transition Infrastructure), the LENS design
// on Kuber's ledger. Every event Kuber records (manual, supervised and autonomous work, human-agent and
// agent-agent interactions) becomes one AgentTrustReceipt with LENS's fields and LENS's 23-argument
// RecordStateTransition call.
//
// What the ledger enforces, so no Kuber instance or agent can rewrite the trail:
//   - a receipt id is written once and never overwritten or deleted;
//   - receipts of one task form a gap-free chain: parentHash must be the hash of the task's latest
//     receipt ("" for the first), so a receipt cannot be dropped, reordered or slipped in later;
//   - a task belongs to one organisation (taskId starts with "<orgId>/");
//   - the time is the ordering service's transaction time, never the submitter's clock.
//
// receiptHash = sha256 over the 23 arguments exactly as submitted, each prefixed by its byte length
// (8 bytes, big endian), so Kuber and any auditor compute it without a canonical JSON form.
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

const receiptArgs = 23

var riskLevels = map[string]bool{"LOW": true, "MEDIUM": true, "HIGH": true, "CRITICAL": true}
var actors = map[string]bool{"AI_AGENT": true, "HUMAN_PROXY": true}

// AgentTrustReceipt is one governed state transition (LENS's receipt; the last five fields are
// written by the ledger).
type AgentTrustReceipt struct {
	ID           string `json:"id"`
	OrgID        string `json:"orgId"`
	TaskID       string `json:"taskId"`
	SessionHex   string `json:"sessionHex"`
	DelegationID string `json:"delegationId"`

	PreviousState string `json:"previousState"`
	NewState      string `json:"newState"`
	EventType     string `json:"eventType"`
	ParentHash    string `json:"parentHash"`

	MakerAgent   string `json:"makerAgent"`
	CheckerAgent string `json:"checkerAgent"`

	AuthorityScope []string `json:"authorityScope"`
	RiskLevel      string   `json:"riskLevel"`

	PolicyVersion string `json:"policyVersion"`
	PolicyHash    string `json:"policyHash"`

	DatasetHash string `json:"datasetHash"`

	ModelVersion    string  `json:"modelVersion"`
	ConfidenceScore float64 `json:"confidenceScore"`

	Timestamp  time.Time `json:"timestamp"`
	Actor      string    `json:"actor"`
	Signatures []string  `json:"signatures"`

	ParentAgentDid string `json:"parentAgentDid"`
	ChildAgentDid  string `json:"childAgentDid"`
	SpawnDepth     int    `json:"spawnDepth"`

	Seq         int    `json:"seq"`
	ReceiptHash string `json:"receiptHash"`
	TxID        string `json:"txId"`
	Submitter   string `json:"submitter"`
}

// TaskHead is the latest receipt of a task's chain.
type TaskHead struct {
	Seq  int    `json:"seq"`
	Hash string `json:"hash"`
	ID   string `json:"id"`
}

// ReceiptHash is the hash the chain links on: the arguments, length-prefixed, in order.
func ReceiptHash(args []string) string {
	h := sha256.New()
	var n [8]byte
	for _, a := range args {
		binary.BigEndian.PutUint64(n[:], uint64(len(a)))
		h.Write(n[:])
		h.Write([]byte(a))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func receiptKey(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	return ctx.GetStub().CreateCompositeKey("gasti~receipt", []string{id})
}

func taskIndexKey(ctx contractapi.TransactionContextInterface, taskID string, seq int) (string, error) {
	return ctx.GetStub().CreateCompositeKey("gasti~task", []string{taskID, fmt.Sprintf("%012d", seq)})
}

func taskHeadKey(ctx contractapi.TransactionContextInterface, taskID string) (string, error) {
	return ctx.GetStub().CreateCompositeKey("gasti~head", []string{taskID})
}

func readTaskHead(ctx contractapi.TransactionContextInterface, taskID string) (*TaskHead, error) {
	k, err := taskHeadKey(ctx, taskID)
	if err != nil {
		return nil, err
	}
	b, err := ctx.GetStub().GetState(k)
	if err != nil || b == nil {
		return nil, err
	}
	var h TaskHead
	if err := json.Unmarshal(b, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

func stringList(field, raw string) ([]string, error) {
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("%s must be a JSON array of strings", field)
	}
	if out == nil {
		out = []string{}
	}
	return out, nil
}

// record validates one receipt's raw arguments against the task chain and writes it. heads carries
// the heads already advanced in this transaction (a batch may extend the same task more than once).
func record(ctx contractapi.TransactionContextInterface, a []string, heads map[string]*TaskHead) (*AgentTrustReceipt, error) {
	if len(a) != receiptArgs {
		return nil, fmt.Errorf("a receipt has %d arguments, not %d", receiptArgs, len(a))
	}
	id, orgID, taskID := a[0], a[1], a[2]
	if id == "" || len(id) > 200 || orgID == "" || taskID == "" {
		return nil, fmt.Errorf("id, orgId and taskId are required")
	}
	if !strings.HasPrefix(taskID, orgID+"/") {
		return nil, fmt.Errorf("receipt %s: task %s does not belong to organisation %s", id, taskID, orgID)
	}
	if a[7] == "" {
		return nil, fmt.Errorf("receipt %s: eventType is required", id)
	}
	if !riskLevels[a[12]] {
		return nil, fmt.Errorf("receipt %s: riskLevel must be LOW, MEDIUM, HIGH or CRITICAL", id)
	}
	if !actors[a[18]] {
		return nil, fmt.Errorf("receipt %s: actor must be AI_AGENT or HUMAN_PROXY", id)
	}
	scope, err := stringList("authorityScope", a[11])
	if err != nil {
		return nil, err
	}
	sigs, err := stringList("signatures", a[19])
	if err != nil {
		return nil, err
	}
	confidence, err := strconv.ParseFloat(a[17], 64)
	if err != nil || confidence < 0 || confidence > 1 {
		return nil, fmt.Errorf("receipt %s: confidenceScore must be a number from 0 to 1", id)
	}
	depth, err := strconv.Atoi(a[22])
	if err != nil || depth < 0 {
		return nil, fmt.Errorf("receipt %s: spawnDepth must be a non-negative integer", id)
	}

	rk, err := receiptKey(ctx, id)
	if err != nil {
		return nil, err
	}
	if existing, err := ctx.GetStub().GetState(rk); err != nil {
		return nil, err
	} else if existing != nil {
		return nil, fmt.Errorf("the state transition %s already exists", id)
	}

	h, seen := heads[taskID]
	if !seen {
		if h, err = readTaskHead(ctx, taskID); err != nil {
			return nil, err
		}
	}
	expectedParent, seq := "", 1
	if h != nil {
		expectedParent, seq = h.Hash, h.Seq+1
	}
	if a[8] != expectedParent {
		return nil, fmt.Errorf("receipt %s does not extend task %s: parentHash must be the hash of receipt %d", id, taskID, seq-1)
	}

	ts, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, fmt.Errorf("failed to read transaction timestamp: %v", err)
	}
	msp, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return nil, err
	}
	hash := ReceiptHash(a)
	r := &AgentTrustReceipt{
		ID: id, OrgID: orgID, TaskID: taskID, SessionHex: a[3], DelegationID: a[4],
		PreviousState: a[5], NewState: a[6], EventType: a[7], ParentHash: a[8],
		MakerAgent: a[9], CheckerAgent: a[10], AuthorityScope: scope, RiskLevel: a[12],
		PolicyVersion: a[13], PolicyHash: a[14], DatasetHash: a[15], ModelVersion: a[16], ConfidenceScore: confidence,
		Timestamp: time.Unix(ts.Seconds, int64(ts.Nanos)).UTC(), Actor: a[18], Signatures: sigs,
		ParentAgentDid: a[20], ChildAgentDid: a[21], SpawnDepth: depth,
		Seq: seq, ReceiptHash: hash, TxID: ctx.GetStub().GetTxID(), Submitter: msp,
	}
	rb, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState(rk, rb); err != nil {
		return nil, err
	}
	ik, err := taskIndexKey(ctx, taskID, seq)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState(ik, []byte(id)); err != nil {
		return nil, err
	}
	next := &TaskHead{Seq: seq, Hash: hash, ID: id}
	hb, err := json.Marshal(next)
	if err != nil {
		return nil, err
	}
	hk, err := taskHeadKey(ctx, taskID)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState(hk, hb); err != nil {
		return nil, err
	}
	heads[taskID] = next
	return r, nil
}

// RecordStateTransition commits one governed state change (LENS's call; 23 positional arguments:
// id, orgId, taskId, sessionHex, delegationId, previousState, newState, eventType, parentHash,
// makerAgent, checkerAgent, authorityScope, riskLevel, policyVersion, policyHash, datasetHash,
// modelVersion, confidenceScore, actor, signatures, parentAgentDid, childAgentDid, spawnDepth).
func (c *AnchorContract) RecordStateTransition(
	ctx contractapi.TransactionContextInterface,
	id string, orgID string, taskID string, sessionHex string, delegationID string,
	previousState string, newState string, eventType string, parentHash string,
	makerAgent string, checkerAgent string, authorityScope []string, riskLevel string,
	policyVersion string, policyHash string, datasetHash string, modelVersion string, confidenceScore float64,
	actor string, signatures []string, parentAgentDid string, childAgentDid string, spawnDepth int,
) error {
	// The typed parameters are LENS's signature; the hash and the checks use the arguments exactly as sent.
	_, params := ctx.GetStub().GetFunctionAndParameters()
	r, err := record(ctx, params, map[string]*TaskHead{})
	if err != nil {
		return err
	}
	rb, _ := json.Marshal(r)
	return ctx.GetStub().SetEvent("StateTransitionRecorded", rb)
}

// RecordStateTransitions commits several receipts in one transaction, in order, under the same rules
// (a JSON array of 23-string argument arrays). All or none are written.
func (c *AnchorContract) RecordStateTransitions(ctx contractapi.TransactionContextInterface, batch string) (int, error) {
	var items [][]string
	if err := json.Unmarshal([]byte(batch), &items); err != nil {
		return 0, fmt.Errorf("batch must be a JSON array of argument arrays")
	}
	if len(items) == 0 || len(items) > 500 {
		return 0, fmt.Errorf("a batch holds 1 to 500 receipts")
	}
	heads := map[string]*TaskHead{}
	ids := make([]string, 0, len(items))
	for _, a := range items {
		r, err := record(ctx, a, heads)
		if err != nil {
			return 0, err
		}
		ids = append(ids, r.ID)
	}
	eb, _ := json.Marshal(map[string]any{"count": len(ids), "first": ids[0], "last": ids[len(ids)-1]})
	return len(ids), ctx.GetStub().SetEvent("StateTransitionsRecorded", eb)
}

// QueryReceipt returns the receipt with the given id.
func (c *AnchorContract) QueryReceipt(ctx contractapi.TransactionContextInterface, id string) (*AgentTrustReceipt, error) {
	k, err := receiptKey(ctx, id)
	if err != nil {
		return nil, err
	}
	b, err := ctx.GetStub().GetState(k)
	if err != nil {
		return nil, fmt.Errorf("failed to read from world state: %v", err)
	}
	if b == nil {
		return nil, fmt.Errorf("the receipt %s does not exist", id)
	}
	var r AgentTrustReceipt
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	return &r, nil
}

// ReceiptExists reports whether a receipt with the given id is on the ledger.
func (c *AnchorContract) ReceiptExists(ctx contractapi.TransactionContextInterface, id string) (bool, error) {
	k, err := receiptKey(ctx, id)
	if err != nil {
		return false, err
	}
	b, err := ctx.GetStub().GetState(k)
	if err != nil {
		return false, fmt.Errorf("failed to read from world state: %v", err)
	}
	return b != nil, nil
}

// QueryByTask returns a task's receipts in chain order.
func (c *AnchorContract) QueryByTask(ctx contractapi.TransactionContextInterface, taskID string) ([]*AgentTrustReceipt, error) {
	it, err := ctx.GetStub().GetStateByPartialCompositeKey("gasti~task", []string{taskID})
	if err != nil {
		return nil, err
	}
	defer it.Close()
	out := []*AgentTrustReceipt{}
	for it.HasNext() {
		kv, err := it.Next()
		if err != nil {
			return nil, err
		}
		r, err := c.QueryReceipt(ctx, string(kv.Value))
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// GetTaskHistory is the name LENS's API service uses.
func (c *AnchorContract) GetTaskHistory(ctx contractapi.TransactionContextInterface, taskID string) ([]*AgentTrustReceipt, error) {
	return c.QueryByTask(ctx, taskID)
}

// GetTaskHead returns the latest receipt of a task's chain as JSON, or "" when it has none.
func (c *AnchorContract) GetTaskHead(ctx contractapi.TransactionContextInterface, taskID string) (string, error) {
	h, err := readTaskHead(ctx, taskID)
	if err != nil || h == nil {
		return "", err
	}
	b, err := json.Marshal(h)
	return string(b), err
}
