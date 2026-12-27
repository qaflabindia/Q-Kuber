"""Atomic per-tenant admission and conservative token reservation.

Admission uses a shared SQLite database on the middleware volume. Prometheus counters track
observed outcomes and token usage in this worker. The database stores no prompts or credentials.
"""
from __future__ import annotations

import sqlite3
import threading
import time
from collections import defaultdict
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from dataclasses import dataclass, field


@dataclass
class TenantUsage:
    requests: dict[str, int] = field(default_factory=lambda: defaultdict(int))     # "<program>:<outcome>"
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0


@dataclass(frozen=True)
class Reservation:
    tenant: str
    day: str
    tokens: int


def attempt_tokens(body_bytes: int, artifact_bytes: int, max_output: int) -> int:
    # A token is never shorter than one byte, so the bytes bound the prompt's tokens. Allow 8192 for adapter
    # formatting and signatures, and double it all for a second adapter attempt. (It was 4 x the bytes: a 120 KB
    # development request reserved about a million tokens, ~30 x what it used, and refused calls with half the
    # day's allowance left; supervised run, 19 Nov 2026.)
    return 2 * (body_bytes + artifact_bytes + 8192 + max_output)


# ACTG WP6: Anthropic's prompt-cache prices, relative to the input price (5-minute cache: reads 0.1x, writes 1.25x).
# tokens_in is all input, cached or not (LiteLLM adds Anthropic's cache reads and writes to prompt_tokens), so the
# daily allowance counts each input token once and only the cost is priced by kind.
CACHE_READ_PRICE, CACHE_WRITE_PRICE = 0.1, 1.25
# 14 Dec 2026: some models read their cache at half that.
_CACHE_READ_PRICE_BY_MODEL = {"claude-sonnet-5-5": 0.05, "claude-opus-5-5": 0.05}


def cache_read_price(model: str | None) -> float:
    """The cache-read price of the model that answered, relative to its input price. A provider prefix is ignored and an
    OpenRouter-style dotted version (claude-sonnet-5.5) names the same model. Any other model keeps CACHE_READ_PRICE."""
    name = str(model or "").rsplit("/", 1)[-1].replace(".", "-")
    return _CACHE_READ_PRICE_BY_MODEL.get(name, CACHE_READ_PRICE)


def input_cost(tokens_in: int, cache_read: int, cache_write: int, price_in_per_m: float,
               model: str | None = None) -> float:
    read, write = max(0, cache_read), max(0, cache_write)
    uncached = max(0, tokens_in - read - write)
    return (uncached + cache_read_price(model) * read + CACHE_WRITE_PRICE * write) * price_in_per_m / 1e6


class Limiter:
    def __init__(self, per_minute: int | None, tokens_per_day: int | None, price_in_per_m: float, price_out_per_m: float,
                 clock=time.time, database: Path | None = None):
        self.per_minute, self.tokens_per_day = per_minute, tokens_per_day
        self.price_in, self.price_out = price_in_per_m, price_out_per_m
        self._clock = clock
        self._usage: dict[str, TenantUsage] = defaultdict(TenantUsage)
        self._lock = threading.Lock()
        self.rejections: dict[str, int] = defaultdict(int)
        self._db = sqlite3.connect(database or ":memory:", timeout=2, isolation_level=None, check_same_thread=False)
        if database:
            self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript("""
            CREATE TABLE IF NOT EXISTS admissions (tenant TEXT NOT NULL, at REAL NOT NULL);
            CREATE INDEX IF NOT EXISTS admissions_window ON admissions (at, tenant);
            CREATE TABLE IF NOT EXISTS daily_usage (
                tenant TEXT NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL,
                PRIMARY KEY (tenant, day)
            );
        """)

    @contextmanager
    def _transaction(self):
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield self._db
                self._db.commit()
            except BaseException:
                self._db.rollback()
                raise

    def admit(self, tenant: str, tokens: int, tokens_per_day: int | None = None) -> Reservation | str:
        """Reserve the prospective cost before the provider call, or return a refusal code."""
        now = self._clock()
        day = time.strftime("%Y-%m-%d", time.gmtime(now))
        with self._transaction() as db:
            db.execute("DELETE FROM admissions WHERE at <= ?", (now - 60,))
            db.execute("DELETE FROM daily_usage WHERE day < ?", (day,))
            used = db.execute("SELECT tokens FROM daily_usage WHERE tenant = ? AND day = ?", (tenant, day)).fetchone()
            requests, = db.execute("SELECT count(*) FROM admissions WHERE tenant = ?", (tenant,)).fetchone()
            day_limit = tokens_per_day or self.tokens_per_day   # None: no limit; usage is still counted
            if day_limit is not None and (used[0] if used else 0) + tokens > day_limit:
                self.rejections["budget_exhausted"] += 1
                return "budget_exhausted"
            if self.per_minute is not None and requests >= self.per_minute:
                self.rejections["rate_limited"] += 1
                return "rate_limited"
            db.execute("INSERT INTO admissions (tenant, at) VALUES (?, ?)", (tenant, now))
            db.execute("""
                INSERT INTO daily_usage (tenant, day, tokens) VALUES (?, ?, ?)
                ON CONFLICT (tenant, day) DO UPDATE SET tokens = tokens + excluded.tokens
            """, (tenant, day, tokens))
            return Reservation(tenant, day, tokens)

    def record(self, reservation: Reservation, program: str, outcome: str, tokens_in: int, tokens_out: int,
               unknown_tokens: int = 0, cache_read: int = 0, cache_write: int = 0, model: str | None = None) -> int:
        """Settle the reservation and return the tenant's day total as the allowance counts it (with any reservations
        still held for calls whose usage is unknown), so the core can show the figure the allowance is enforced on."""
        observed = tokens_in + tokens_out
        with self._transaction() as db:
            if observed or unknown_tokens:
                db.execute("UPDATE daily_usage SET tokens = tokens + ? WHERE tenant = ? AND day = ?",
                           (observed + unknown_tokens - reservation.tokens, reservation.tenant, reservation.day))
            # Unknown provider usage (including timeouts) stays reserved until the UTC day ends.
            u = self._usage[reservation.tenant]
            u.requests[f"{program}:{outcome}"] += 1
            u.tokens_in += tokens_in
            u.tokens_out += tokens_out
            u.cost_usd += input_cost(tokens_in, cache_read, cache_write, self.price_in, model) + tokens_out * self.price_out / 1e6
            row = db.execute("SELECT tokens FROM daily_usage WHERE tenant = ? AND day = ?", (reservation.tenant, reservation.day)).fetchone()
            return int(row[0]) if row else 0

    def release(self, reservation: Reservation, program: str, outcome: str) -> None:
        """Return a reservation in full: the provider refused the request (a 4xx), or no call was made, so nothing
        was used. Supervised runs (19 Nov 2026) counted 9.7M against 4.7M used, from refusals kept until midnight."""
        with self._transaction() as db:
            db.execute("UPDATE daily_usage SET tokens = max(0, tokens - ?) WHERE tenant = ? AND day = ?",
                       (reservation.tokens, reservation.tenant, reservation.day))
            self._usage[reservation.tenant].requests[f"{program}:{outcome}"] += 1

    def snapshot(self) -> dict[str, TenantUsage]:
        with self._lock:
            return deepcopy(dict(self._usage))

    def prometheus(self, gate_ok: bool) -> str:
        def esc(s: str) -> str:
            return s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
        lines = [
            "# HELP agentmw_processing_approved 1 when the model-processing gate is open",
            "# TYPE agentmw_processing_approved gauge",
            f"agentmw_processing_approved {1 if gate_ok else 0}",
            "# TYPE agentmw_requests_total counter",
            "# TYPE agentmw_tokens_in_total counter",
            "# TYPE agentmw_tokens_out_total counter",
            "# TYPE agentmw_cost_usd_total counter",
            "# TYPE agentmw_rejections_total counter",
        ]
        for tenant, u in sorted(self.snapshot().items()):
            t = esc(tenant)
            for key, n in sorted(u.requests.items()):
                program, outcome = key.split(":", 1)
                lines.append(f'agentmw_requests_total{{tenant="{t}",program="{program}",outcome="{outcome}"}} {n}')
            lines.append(f'agentmw_tokens_in_total{{tenant="{t}"}} {u.tokens_in}')
            lines.append(f'agentmw_tokens_out_total{{tenant="{t}"}} {u.tokens_out}')
            lines.append(f'agentmw_cost_usd_total{{tenant="{t}"}} {u.cost_usd:.6f}')
        with self._lock:
            rejections = sorted(self.rejections.items())
        for reason, n in rejections:
            lines.append(f'agentmw_rejections_total{{reason="{reason}"}} {n}')
        return "\n".join(lines) + "\n"
