"""Run inside agent-mw: signed, synthetic gateway smoke; emits no credentials or private data."""
import datetime
import json
import os
if os.environ.get("KUBER_LIVE_LLM_APPROVED") != "1":
    raise SystemExit("Live LLM tests/probes require explicit user approval for this run; set KUBER_LIVE_LLM_APPROVED=1 only after approval.")
import ssl
import urllib.error
import urllib.request
from agentmw.auth import AUTH_HEADER, auth_key, sign_request
from agentmw.gate import PROCESSING_HEADER

path = "/v1/compose"
body = json.dumps({"request": "Confirm the supplied synthetic service status.", "tool_outputs": [{"tool": "kuber_attention", "output": '{"status":"ready"}'}], "draft": "The synthetic service status is ready."}, separators=(",", ":")).encode()
header = sign_request(auth_key(os.environ["AGENT_MW_SECRET"]), method="POST", path=path, body=body, tenant="synthetic-provider-smoke", principal="superuser:synthetic", session="synthetic-session-20261027")
request = urllib.request.Request("https://agent-mw:8443" + path, body, {AUTH_HEADER: header, PROCESSING_HEADER: os.environ["KUBER_LLM_PROCESSING_APPROVED"], "Content-Type": "application/json"})
report = {"checkedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "primary": os.environ.get("AGENT_MW_MODEL"), "fallback": os.environ.get("AGENT_MW_FALLBACK_MODEL"), "syntheticOnly": True, "financialDataSent": False, "sourceCodeSent": False, "anthropicApiVersion": "2023-06-01"}
try:
    with urllib.request.urlopen(request, context=ssl.create_default_context(cafile="/certs/ca.crt"), timeout=30) as response:
        data = json.load(response)
        report.update({"httpStatus": response.status, "servedModel": data.get("meta", {}).get("model"), "grounding": data.get("grounding"), "answer": data.get("answer")})
except urllib.error.HTTPError as error:
    data = json.load(error)
    report.update({"httpStatus": error.code, "error": data.get("error")})
print(json.dumps(report, indent=2))
raise SystemExit(0 if report.get("httpStatus") == 200 and report.get("grounding", {}).get("ok") else 1)
