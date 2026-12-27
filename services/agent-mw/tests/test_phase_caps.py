"""ACTG WP4 (27 Nov 2026): output limits per phase of the turn, and a cut-off reply as an explicit error. No network."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from agentmw.app import create_app
from agentmw.config import DEFAULT_PHASE_CAPS, cap_for, phase_caps_from
from agentmw.fake_lm import FakeLM
from agentmw.programs import PROGRAMS, OutputTruncated, run_program
from agentmw.schemas import NextStepRequest

from conftest import TODAY, Mw, decision, make_settings, next_step_body


def test_phase_limits_come_from_the_measured_outputs_and_never_pass_the_deployment_limit(tmp_path):
    s = make_settings(tmp_path, max_tokens=16000)
    assert cap_for(s, "check") == 6000 and cap_for(s, "revise") == 6000 and cap_for(s, "compose") == 8000 and cap_for(s, "recompose") == 10000
    assert cap_for(s, "step") == 16000 and cap_for(s, None) == 16000          # the step keeps AGENT_MW_MAX_TOKENS
    assert cap_for(make_settings(tmp_path, max_tokens=4096), "compose") == 4096


def test_phase_limits_can_be_changed_or_switched_off():
    assert phase_caps_from(None) == DEFAULT_PHASE_CAPS
    assert phase_caps_from("0") == {} and phase_caps_from("off") == {}
    caps = phase_caps_from("check=3000, step=12000, bogus=5, compose=x, recompose=99999")
    assert caps["check"] == 3000 and caps["step"] == 12000 and caps["compose"] == 8000 and caps["recompose"] == 16000
    assert "bogus" not in caps


def test_the_request_names_its_phase_and_an_unknown_phase_is_refused():
    assert NextStepRequest.model_validate(next_step_body(phase="check")).phase == "check"
    with pytest.raises(Exception):
        NextStepRequest.model_validate(next_step_body(phase="plan"))


class SpyLM(FakeLM):
    copies: list[dict] = []

    def copy(self, **kwargs):
        SpyLM.copies.append(kwargs)
        return super().copy(**kwargs)


def test_a_check_call_runs_on_its_phase_limit_and_a_step_on_the_deployment_limit(tmp_path, responder_box):
    SpyLM.copies = []
    lm = SpyLM(lambda m: responder_box["fn"](m))
    lm.kwargs["max_tokens"] = 16000
    responder_box["fn"] = decision(action="tool", tool="kuber_accounts", args={})
    mw = Mw(create_app(make_settings(tmp_path, max_tokens=16000), lm=lm, today=TODAY))
    assert mw.post("/v1/next-step", next_step_body(phase="check")).status_code == 200
    assert SpyLM.copies == [{"max_tokens": 6000}]
    assert mw.post("/v1/next-step", next_step_body(phase="check")).status_code == 200
    assert len(SpyLM.copies) == 1                                            # the capped copy is kept
    assert mw.post("/v1/next-step", next_step_body(phase="step")).status_code == 200
    assert mw.post("/v1/next-step", next_step_body()).status_code == 200
    assert len(SpyLM.copies) == 1                                            # steps use the LM as configured


class _CutOff:
    """A module whose model reply stopped at the output limit, so it could not be parsed."""

    def __init__(self, lm, reason="length"):
        self.lm, self.reason = lm, reason

    def predictors(self):
        return []

    def __call__(self, **_):
        self.lm.history.append({"response": SimpleNamespace(choices=[SimpleNamespace(finish_reason=self.reason)])})
        raise ValueError("Adapter could not parse the reply")


def test_a_reply_cut_off_at_the_limit_is_an_explicit_error_and_nothing_from_it_is_used():
    lm = SimpleNamespace(model="fake/x", kwargs={"max_tokens": 6000}, history=[])
    req = NextStepRequest.model_validate(next_step_body(phase="check"))
    with pytest.raises(OutputTruncated, match="6000-token output limit"):
        run_program(_CutOff(lm), PROGRAMS["next_step"], req, lm)
    other = SimpleNamespace(model="fake/x", kwargs={"max_tokens": 6000}, history=[])
    with pytest.raises(ValueError):                                          # any other failure is unchanged
        run_program(_CutOff(other, reason="stop"), PROGRAMS["next_step"], req, other)
