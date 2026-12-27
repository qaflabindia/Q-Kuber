"""Minimal synthetic inference probes. Never sends financial data, source, or credentials in output."""
import concurrent.futures
import datetime
import json
import os
if os.environ.get("KUBER_LIVE_LLM_APPROVED") != "1":
    raise SystemExit("Live LLM tests/probes require explicit user approval for this run; set KUBER_LIVE_LLM_APPROVED=1 only after approval.")
from pathlib import Path
import urllib.request
import urllib.error


def probe(provider):
    key = os.environ.get("OPENAI_API_KEY" if provider == "openai" else "ANTHROPIC_API_KEY")
    if not key:
        return {"status": "not_configured"}
    model = "gpt-6.2-sol" if provider == "openai" else "claude-sonnet-5-5"
    payload = {"model": model, "messages": [{"role": "user", "content": "Reply with only OK."}]}
    headers = {"Content-Type": "application/json"}
    if provider == "openai":
        endpoint = "https://api.openai.com/v1/chat/completions"
        headers["Authorization"] = "Bearer " + key
        payload["max_completion_tokens"] = 16
    else:
        endpoint = "https://api.anthropic.com/v1/messages"
        headers.update({"x-api-key": key, "anthropic-version": "2023-06-01"})
        payload["max_tokens"] = 16
    request = urllib.request.Request(endpoint, json.dumps(payload).encode(), headers)
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            data = json.load(response)
            answer = data["choices"][0]["message"]["content"] if provider == "openai" else "".join(item.get("text", "") for item in data.get("content", []))
            return {"httpStatus": response.status, "status": "available" if answer.strip().strip(".") == "OK" else "unexpected_response", "servedModel": data.get("model"), "usage": data.get("usage")}
    except urllib.error.HTTPError as error:
        try:
            detail = json.load(error).get("error", {})
        except (ValueError, TypeError):
            detail = {}
        return {"httpStatus": error.code, "status": "unavailable", "error": detail.get("code") or detail.get("type") or "http_error"}
    except (OSError, ValueError, KeyError):
        return {"status": "unavailable", "error": "transport_or_response_error"}


if __name__ == "__main__":
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        providers = dict(zip(["openai", "anthropic"], pool.map(probe, ["openai", "anthropic"])))
    report = {"checkedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "primary": os.environ.get("AGENT_MW_MODEL", "openai/gpt-6.2-sol"), "fallback": os.environ.get("AGENT_MW_FALLBACK_MODEL", "anthropic/claude-sonnet-5-5"), "providers": providers, "syntheticInput": True, "financialDataSent": False, "sourceCodeSent": False, "accountBalanceVerified": False}
    Path("requirements/evidence/provider-availability-2026-10-27.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))
