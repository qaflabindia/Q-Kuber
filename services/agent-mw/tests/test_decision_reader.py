"""decision_reader: a tool call is what the model wrote, or nothing (12 Dec 2026)."""
from __future__ import annotations

import json
import logging

import pytest

from agentmw.decision_reader import DecisionUnreadable, read_decision

from conftest import next_step_body

HEAD = "[[ ## reasoning ## ]]\nI will search.\n\n[[ ## decision ## ]]\n"
CALL = {"action": "tool", "tool": "kuber_bash", "args": {"command": "ls"}}
SCRIPT = "python3 - <<'X'\nprint(\"a\")\nd = {\"k\": \"v\"}\nX"


@pytest.mark.parametrize("text", [
    HEAD + json.dumps(CALL) + "\n\n[[ ## completed ## ]]",
    HEAD + "```json\n" + json.dumps(CALL, indent=1) + "\n```",
    HEAD + "Let me look.\n" + json.dumps(CALL) + "\nThen I will read it.",
    "I will search.\n\n[[ ## decision ## ]]\n" + json.dumps(CALL),            # no reasoning header
    "[[ ## decision ## ]]\n" + json.dumps(CALL),
    json.dumps(CALL),
    "```json\n" + json.dumps({"reasoning": "x", "decision": CALL}) + "\n```",
    HEAD + json.dumps({**CALL, "args": json.dumps(CALL["args"])}),             # the same object as a JSON string
])
def test_a_complete_decision_is_read_whatever_is_around_it(text):
    _, d = read_decision(text)
    assert (d.action, d.tool, d.args) == ("tool", "kuber_bash", {"command": "ls"})


@pytest.mark.parametrize("command", [SCRIPT, "grep x\n[[ ## decision ## ]]\n[[ ## foo ## ]]\ny", "a\\.b|c\\(", "₹ {not json} ```"])
def test_a_command_arrives_character_for_character(command):
    _, d = read_decision(HEAD + json.dumps({**CALL, "args": {"command": command}}))
    assert d.args == {"command": command}
    raw = json.dumps({**CALL, "args": {"command": command}}, ensure_ascii=False).replace("\\n", "\n")   # real line breaks in the string
    assert read_decision(HEAD + raw)[1].args == {"command": command}


@pytest.mark.parametrize("text,code", [
    ("", "empty"), ("  \n", "empty"),
    ("I will search now.", "no_decision"),
    ("I will run " + json.dumps(CALL) + " next", "no_decision"),
    (json.dumps(CALL) + "\n" + json.dumps(CALL), "no_decision"),
    (HEAD + '{"action":"tool","tool":"kuber_bash","args":{"command":"' + SCRIPT + '"}}', "not_json"),   # was run cut short
    (HEAD + '{"action":"tool","tool":"kuber_bash","args":{"command":"ls', "not_json"),
    (HEAD + '{"action":"tool","tool":"kuber_bash","args":{"command":"ls","command":"rm"}}', "repeated_key"),
    (HEAD + json.dumps({"action": "tool", "tool": "kuber_bash", "command": "ls"}), "unknown_fields"),    # was read as no args
    (HEAD + json.dumps({"action": "tools", "calls": [{"name": "a", "input": {}}] * 2}), "unknown_fields"),
    (HEAD + json.dumps([CALL, CALL]), "wrong_shape"),
    (HEAD + json.dumps({"action": "kuber_bash", "args": {"command": "ls"}}), "wrong_shape"),
    (HEAD + json.dumps({**CALL, "args": "ls"}), "wrong_shape"),
    (HEAD + '<invoke name="kuber_bash"><parameter name="command">ls {a}</parameter></invoke>', "native_tool_call"),
])
def test_anything_else_is_refused_by_name_and_never_guessed(text, code):
    with pytest.raises(DecisionUnreadable) as e:
        read_decision(text)
    assert e.value.code == code


def test_a_reason_never_holds_the_reply():
    secret = "Meera Iyer 45,000"
    for bad in ({"action": secret}, {**CALL, secret: 1}, {**CALL, "args": secret}, [secret]):
        with pytest.raises(DecisionUnreadable) as e:
            read_decision(HEAD + json.dumps(bad))
        assert "Meera" not in str(e.value) and "45,000" not in str(e.value)


def replies(*texts):
    left = list(texts)
    return lambda messages: left.pop(0)


def test_the_endpoint_reports_and_logs_a_corrected_reply(mw, responder_box, caplog):
    responder_box["fn"] = replies("SECRET prose", HEAD + json.dumps({"action": "tool", "tool": "kuber_pnl", "args": {"from": "a", "to": "b"}}))
    with caplog.at_level(logging.WARNING, logger="agentmw"):
        r = mw.post("/v1/next-step", next_step_body())
    assert r.status_code == 200 and r.json()["args"] == {"from": "a", "to": "b"}
    assert r.json()["meta"]["lmCalls"] == 2 and r.json()["meta"]["unreadable"] == ["no_decision: the reply has no decision JSON"]
    assert "read after a correction" in caplog.text and "no_decision" in caplog.text and "SECRET" not in caplog.text


def test_two_unreadable_replies_are_a_refusal_with_its_reason_and_cost(mw, responder_box, caplog):
    responder_box["fn"] = replies("SECRET one", HEAD + '{"action":"tool","tool":"kuber_pnl","args":{"from":"SECRET')
    with caplog.at_level(logging.WARNING, logger="agentmw"):
        r = mw.post("/v1/next-step", next_step_body())
    body = r.json()
    assert r.status_code == 422 and body["error"] == "malformed_output" and "not_json" in body["detail"]
    assert body["meta"]["lmCalls"] == 2 and body["meta"]["tokensIn"] > 0 and len(body["meta"]["unreadable"]) == 2
    assert "SECRET" not in r.text and "SECRET" not in caplog.text and "gave up" in caplog.text


def test_refused_arguments_name_what_was_sent(mw, responder_box):
    responder_box["fn"] = replies(HEAD + json.dumps({"action": "tool", "tool": "kuber_pnl", "args": {"start": "SECRET"}}))
    detail = mw.post("/v1/next-step", next_step_body()).json()["detail"]
    assert "'from' is a required property" in detail and "You sent: start" in detail and "SECRET" not in detail
