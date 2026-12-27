"""AGT-33/34: a workspace's own compiled programs and the in-app optimise job. No network: the fake LM."""
from __future__ import annotations

import time
from pathlib import Path

from conftest import next_step_body
from agentmw.artifacts import content_hash
from agentmw.optimize.compile import optimise_rows
from agentmw.optimize.dataset import read_rows
from agentmw.fake_lm import FakeLM, heuristic_responder

SAMPLE = Path(__file__).resolve().parents[1] / "optimize" / "sample" / "golden.sample.jsonl"
ROWS = read_rows(SAMPLE)


def candidate(program: str = "next_step") -> dict:
    return optimise_rows(program, ROWS, optimizer="gepa", seed=7, lm=FakeLM(heuristic_responder), budget=8,
                         regression=ROWS)


def artifact(program: str = "next_step", **over) -> dict:
    c = candidate(program)
    return {"id": f"ws-{program}-v1", "program": program, "version": "1", "sha256": c["sha256"],
            "approvedBy": "controller:asha", "approvedAt": "2026-11-16", "content": c["content"], **over}


def test_optimise_rows_reports_candidate_and_regression_evaluation():
    a, b = candidate(), candidate()
    assert a["sha256"] == b["sha256"] == content_hash(a["content"])        # same seed and rows: same candidate
    ev = a["evaluation"]
    assert ev["metric"] == "next_step.tool_args.v1" and ev["examples"] == 5
    assert set(ev["hardFailures"]) == {"incumbent", "candidate"}
    assert len(ev["perExample"]) == 5 and all({"id", "incumbent", "candidate"} <= set(p) for p in ev["perExample"])
    assert set(a["scores"]) == {"before", "after"} and a["split"]["holdout"] >= 1
    assert "lm" not in str(a["content"].get("lm", ""))                     # no model chosen by the artifact


def test_optimise_rows_needs_three_examples():
    import pytest
    with pytest.raises(ValueError, match="at least 3"):
        optimise_rows("next_step", ROWS[:1], optimizer="gepa", seed=7, lm=FakeLM(heuristic_responder))


def test_workspace_artifact_runs_for_that_call_and_is_named_in_meta(mw):
    art = artifact()
    r = mw.post("/v1/next-step", next_step_body(artifact=art))
    assert r.status_code == 200, r.text
    assert r.json()["meta"]["artifactId"] == art["id"] and r.json()["meta"]["artifactHash"] == art["sha256"]
    r = mw.post("/v1/next-step", next_step_body())                         # without it: the deployment's program
    assert r.json()["meta"]["artifactId"] is None


def test_workspace_artifact_is_checked(mw):
    art = artifact()
    bad = {**art, "sha256": "0" * 64}
    assert mw.post("/v1/next-step", next_step_body(artifact=bad)).json()["error"] == "artifact_invalid"
    unapproved = {**art, "approvedBy": "pending"}
    assert "approver" in mw.post("/v1/next-step", next_step_body(artifact=unapproved)).json()["detail"]
    wrong = {**art, "program": "compose"}
    assert mw.post("/v1/next-step", next_step_body(artifact=wrong)).status_code == 422
    content = {**art["content"], "self": {"lm": {"model": "openai/gpt-x"}, "signature": {}}}
    with_lm = {**art, "content": content, "sha256": content_hash(content)}
    assert "LM configuration" in mw.post("/v1/next-step", next_step_body(artifact=with_lm)).json()["detail"]


def poll(mw, job: str, tenant: str = "t1") -> dict:
    for _ in range(300):
        r = mw.post("/v1/optimize/status", {"job": job}, tenant=tenant)
        assert r.status_code == 200, r.text
        if r.json()["status"] != "running":
            return r.json()
        time.sleep(0.05)
    raise AssertionError("optimise job did not finish")


def test_optimize_job_returns_a_candidate_for_the_calling_workspace_only(mw):
    r = mw.post("/v1/optimize", {"program": "next_step", "rows": ROWS, "regression": ROWS, "budget": 8})
    assert r.status_code == 202, r.text
    job = r.json()["job"]
    assert mw.post("/v1/optimize/status", {"job": job}, tenant="t2").status_code == 404   # another workspace cannot read it
    done = poll(mw, job)
    assert done["status"] == "succeeded", done
    res = done["result"]
    assert res["sha256"] == content_hash(res["content"]) and res["evaluation"]["examples"] == 5
    assert res["incumbent"] == {"id": None, "sha256": None}


def test_optimize_against_the_workspace_incumbent(mw):
    inc = artifact()
    r = mw.post("/v1/optimize", {"program": "next_step", "rows": ROWS, "regression": ROWS, "budget": 8, "incumbent": inc})
    assert r.status_code == 202, r.text
    assert poll(mw, r.json()["job"])["result"]["incumbent"] == {"id": inc["id"], "sha256": inc["sha256"]}


def test_optimize_refuses_without_processing_approval_or_signature(mw):
    body = {"program": "next_step", "rows": ROWS}
    assert mw.post("/v1/optimize", body, approval=None).json()["error"] == "processing_not_approved"
    assert mw.post("/v1/optimize", body, sign=False).status_code == 401
    assert mw.post("/v1/optimize", {"program": "next_step", "rows": ROWS[:2]}).status_code == 422


def test_failed_job_reports_its_reason(mw):
    rows = [r for r in ROWS if "gold" not in r]                           # no next_step gold at all
    r = mw.post("/v1/optimize", {"program": "next_step", "rows": rows, "budget": 8})
    done = poll(mw, r.json()["job"])
    assert done["status"] == "failed" and "at least 3" in done["error"]
