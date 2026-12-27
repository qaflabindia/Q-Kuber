#!/usr/bin/env python3
"""Translate UI wiki words through Sarvam and check each one before it may be stored.

This calls a paid provider: run it only with the owner's approval for that run (AGENTS.md).
The key is read from SARVAM_API_KEY and is never printed. Nothing is written to the wiki here; the script leaves
store.json (words that passed, for `ui-wiki-cli fill`) and a review CSV (words a person must decide).

Passes per batch: translate with page context and the glossary; back-translate without the source; judge the
back-translation against the source; re-translate what was flagged, so the reviewer sees two versions.
Finished batches are saved, so a stopped run continues where it was.

  SARVAM_API_KEY=... python3 -u scripts/ui-translate.py --lang ta --words words.json --todo missing.json --out DIR
"""
import argparse, csv, hashlib, json, os, re, sys, threading, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

NAMES = {"ta": "Tamil", "hi": "Hindi", "te": "Telugu", "kn": "Kannada", "ml": "Malayalam", "mr": "Marathi", "bn": "Bengali", "gu": "Gujarati"}
SCRIPT = {"ta": r"[஀-௿]", "hi": r"[ऀ-ॿ]", "te": r"[ఀ-౿]", "kn": r"[ಀ-೿]", "ml": r"[ഀ-ൿ]", "mr": r"[ऀ-ॿ]", "bn": r"[ঀ-৿]", "gu": r"[઀-૿]"}
BUTTON = {"ta": "the plain imperative stem, as Android and Windows Tamil do (Save = சேமி, Delete = நீக்கு, Cancel = ரத்துசெய்)"}
ALLOWED = r"Q-Kuber|Kuber|GSTR-2B|GSTIN|GST|CGST|SGST|IGST|TDS|TCS|PAN|TAN|IFSC|UPI|CSV|JSON|PDF|XML|SHA-256|INR|USD|MSME|FIFO|GRNI|CWIP|FCRA|IFRS|ISIN|IRN|SMS|Zoho Books|Zoho|Tally|QuickBooks|API|URL|ID"
MODEL = "sarvam-105b"

p = argparse.ArgumentParser()
p.add_argument("--lang", required=True, choices=sorted(NAMES))
p.add_argument("--words", required=True, help="ui-strings.mjs words output, for the page each word is on")
p.add_argument("--todo", required=True, help="JSON list of English words still missing (ui-wiki-cli missing)")
p.add_argument("--out", required=True)
p.add_argument("--glossary")
p.add_argument("--workers", type=int, default=3)
p.add_argument("--max-tokens", type=int, default=5_000_000, help="stop starting batches past this total")
p.add_argument("--limit", type=int, default=0, help="only the first N words")
a = p.parse_args()

KEY = os.environ.get("SARVAM_API_KEY") or sys.exit("SARVAM_API_KEY is not set")
NAME = NAMES[a.lang]
CONTEXT = {w["en"]: w.get("context", "") for w in json.load(open(a.words))}
TODO = json.load(open(a.todo))
if a.limit: TODO = TODO[: a.limit]
glossary_path = a.glossary or os.path.join(os.path.dirname(os.path.abspath(__file__)), f"ui-glossary-{a.lang}.json")
GLOSSARY = json.load(open(glossary_path)) if os.path.exists(glossary_path) else {}
GLOSSARY.pop("_note", None)
os.makedirs(os.path.join(a.out, "batches"), exist_ok=True)

def where(en):
    c = re.sub(r"^routes/|/?\+page\.svelte$|/?\+layout\.svelte$|^lib/components/|\.svelte$", "", CONTEXT.get(en, "")).strip("/")
    return c.replace("/", " > ") or "home"

SYSTEM = f"""You translate the interface of Kuber, an accounting application for Indian companies (ledgers, vouchers, GST, TDS, audit), into {NAME}. Users are accountants.
Rules:
1. Translate the WHOLE meaning. Never drop or add a word that changes the meaning (require, must, only, not, at least, all). Do not shorten.
2. Use ordinary {NAME} accounting vocabulary. If the everyday term is an English loanword written in {NAME} script (as Indian accountants do), write it in {NAME} script. Do not leave English words in Latin script, except statutory codes, file formats and names of products and companies (Kuber, Q-Kuber, GST, TDS, PAN, IFSC, UPI, CSV, JSON, SHA-256, INR).
3. Register: buttons and commands use {BUTTON.get(a.lang, "the short imperative form used in that language's mainstream software")}; field labels, headings and column titles are noun phrases; messages and help text are complete, polite, formal sentences. Use the same word for the same concept every time.
4. Keep numbers, currency symbols, arrows and punctuation as in the source.
5. Fixed vocabulary, always use exactly this: {json.dumps(GLOSSARY, ensure_ascii=False)}
6. Each item has a "where" (the page it appears on) so you can pick the right sense of short words."""

lock = threading.Lock()
usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
fatal = threading.Event()

class Unparseable(Exception): pass

def chat(system, payload):
    """One request. Returns the JSON object in the reply, keyed by item id."""
    body = {"model": MODEL, "temperature": 0, "max_tokens": 16384, "reasoning_effort": "low",
            "messages": [{"role": "system", "content": system + '\nReturn ONLY a JSON object that maps each item "id" (as a string) to your answer for it. No commentary.'},
                         {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}]}
    waits = [5, 15, 45, 90, 180]
    for attempt in range(len(waits) + 1):
        if fatal.is_set(): raise RuntimeError("stopped")
        req = urllib.request.Request("https://api.sarvam.ai/v1/chat/completions", json.dumps(body).encode(),
                                     {"Content-Type": "application/json", "Authorization": "Bearer " + KEY, "api-subscription-key": KEY})
        try:
            with urllib.request.urlopen(req, timeout=300) as r: resp = json.load(r)
            break
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300].replace(KEY, "<key>")
            if e.code not in (408, 429, 500, 502, 503, 504) or attempt == len(waits):
                if e.code in (401, 402, 403) or (e.code == 429 and attempt == len(waits)): fatal.set()
                raise RuntimeError(f"HTTP {e.code} {detail}")
            print(f"  retry in {waits[attempt]}s: HTTP {e.code}", flush=True)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt == len(waits): raise RuntimeError(f"network: {e}")
            print(f"  retry in {waits[attempt]}s: network", flush=True)
        time.sleep(waits[attempt])
    u = resp.get("usage") or {}
    with lock:
        for k in usage: usage[k] += u.get(k, 0)
    text = re.sub(r"<think>.*?</think>", "", resp["choices"][0]["message"]["content"] or "", flags=re.S).strip()
    m = re.search(r"\{.*\}", text, flags=re.S)
    try: return {str(k): v for k, v in json.loads(m.group(0)).items()}
    except Exception: raise Unparseable(text[:200])

def ask(system, items):
    """chat(), splitting the batch in half when the reply cannot be read."""
    try: return chat(system, items)
    except Unparseable:
        if len(items) == 1:
            try: return chat(system, items)
            except Unparseable: return {}
        mid = len(items) // 2
        return {**ask(system, items[:mid]), **ask(system, items[mid:])}

def lost_symbols(en, tr):
    need = re.findall(r"\d+|₹|→|←|%|\{[^}]*\}", en)
    return [x for x in need if x not in tr]

# Values a person types or a machine reads (emails, web addresses, codes, identifiers, file names): translating them breaks them.
LITERAL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?://\S+|\b[\w-]+\.(?:com|in|org|net|io|md|csv|json|pdf|xml|env|yml)\b"
                     r"|\b[A-Za-z0-9]*[A-Z]{2,}[A-Za-z]*[-/_]?\d[\w/-]*|\b[a-z]+_[a-z_]+\b|\b[a-z]+:[a-z][\w.-]*")

def lost_literals(en, tr):
    if re.fullmatch(r"[a-z0-9]+(?:[-_.:][a-z0-9]+)+", en) and re.search(r"[-_:.]", en) and en != tr: return [en]
    return [x for x in LITERAL.findall(en) if x.rstrip(".") not in tr]

def problems_of(en, tr):
    """Checks that need no model."""
    out = []
    if not isinstance(tr, str) or not tr.strip(): return ["no translation"]
    if not re.search(SCRIPT[a.lang], tr): out.append(f"not in {NAME} script")
    if re.search(r"[A-Za-z]{3,}", re.sub(ALLOWED, "", tr)): out.append("English left in")
    if lost_symbols(en, tr): out.append("lost " + " ".join(lost_symbols(en, tr)))
    if lost_literals(en, tr): out.append("a typed value was changed: " + " ".join(lost_literals(en, tr)))
    return out

def run_batch(words):
    path = os.path.join(a.out, "batches", hashlib.sha1("\n".join(words).encode()).hexdigest()[:16] + ".json")
    if os.path.exists(path): return json.load(open(path))
    ids = [str(i + 1) for i in range(len(words))]
    en = dict(zip(ids, words))
    first = ask(SYSTEM, [{"id": i, "en": en[i], "where": where(en[i])} for i in ids])
    have = [i for i in ids if isinstance(first.get(i), str) and first[i].strip()]
    back = ask(f"Translate each {NAME} user-interface string of an accounting application into plain English, as literally as you can. You are not told the original; do not guess a nicer wording.",
               [{"id": i, "text": first[i]} for i in have]) if have else {}
    verdict = ask('You check translations of an accounting application\'s interface. For each item compare "en" (the original) with "back" (a literal back-translation of the translation). Answer "ok" if the meaning is the same, including its force (require / must / only / not) and its sense (a passkey is not a password; a window is an application window). Otherwise answer "problem: " plus the difference in a few words. Small wording differences are fine.',
                  [{"id": i, "en": en[i], "where": where(en[i]), "back": back.get(i, "")} for i in have]) if have else {}
    flagged = {}
    for i in ids:
        notes = problems_of(en[i], first.get(i))
        v = str(verdict.get(i, "")).strip()
        if i in have and not v.lower().startswith("ok"): notes.append(v or "checker gave no answer")
        if notes: flagged[i] = "; ".join(notes)
    second = ask(SYSTEM + "\nEach item below was translated badly before. Translate it again and fix the stated problem; if the previous translation was right, return it unchanged.",
                 [{"id": i, "en": en[i], "where": where(en[i]), "previous": first.get(i, ""), "problem": flagged[i]} for i in flagged]) if flagged else {}
    result = [{"en": en[i], "where": where(en[i]), "first": first.get(i, ""), "back": back.get(i, ""), "flag": flagged.get(i, ""), "second": second.get(i, "") if i in flagged else ""} for i in ids]
    json.dump(result, open(path + ".tmp", "w"), ensure_ascii=False)
    os.replace(path + ".tmp", path)
    return result

def batches(words, max_items=25, max_chars=2200):
    cur, size = [], 0
    for w in words:
        if cur and (len(cur) == max_items or size + len(w) > max_chars): yield cur; cur, size = [], 0
        cur.append(w); size += len(w)
    if cur: yield cur

all_batches = list(batches(TODO))
rows, failed, done, t0 = [], 0, 0, time.time()
print(f"{len(TODO)} words in {len(all_batches)} batches, {a.workers} at a time, into {NAME}", flush=True)

def guarded(b):
    if fatal.is_set() or usage["total_tokens"] > a.max_tokens: raise RuntimeError("not started: stopped or over the token limit")
    return run_batch(b)

with ThreadPoolExecutor(max_workers=a.workers) as pool:
    for f in as_completed([pool.submit(guarded, b) for b in all_batches]):
        done += 1
        try: rows += f.result()
        except Exception as e:
            failed += 1
            print(f"batch failed: {str(e).replace(KEY, '<key>')[:200]}", flush=True)
        if done % 5 == 0 or done == len(all_batches):
            print(f"{done}/{len(all_batches)} batches, {sum(1 for r in rows if not r['flag'])} passed, {sum(1 for r in rows if r['flag'])} flagged, {usage['total_tokens']:,} tokens, {time.time()-t0:.0f}s", flush=True)

order = {w: n for n, w in enumerate(TODO)}
rows.sort(key=lambda r: order[r["en"]])
store = {r["en"]: r["first"].strip() for r in rows if not r["flag"]}
review = [r for r in rows if r["flag"]]
json.dump(store, open(os.path.join(a.out, "store.json"), "w"), ensure_ascii=False, indent=1)
with open(os.path.join(a.out, f"review-{a.lang}.csv"), "w", encoding="utf-8-sig", newline="") as fh:
    w = csv.writer(fh)
    w.writerow(["English", "Page", "First translation", "Second translation", "Why it was flagged", "Your choice"])
    for r in review: w.writerow([r["en"], r["where"], r["first"], r["second"], r["flag"], ""])
summary = {"words": len(TODO), "passed": len(store), "flagged": len(review), "not_processed": len(TODO) - len(rows), "failed_batches": failed, "usage": usage, "seconds": round(time.time() - t0)}
json.dump(summary, open(os.path.join(a.out, "summary.json"), "w"), indent=1)
print("SUMMARY", json.dumps(summary), flush=True)
sys.exit(1 if failed else 0)
