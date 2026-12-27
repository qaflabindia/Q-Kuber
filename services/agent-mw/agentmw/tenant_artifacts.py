"""A workspace's own compiled programs (AGT-34) and the in-app optimise jobs (AGT-33).

The deployment's artifacts come from `agent/artifacts` behind `agent/prompts.lock.json` (artifacts.py).
A workspace that has learnt from its own work has its own: the core keeps them sealed in its database,
applies the promotion gate, records the approval of a person other than the one who asked for the run,
and sends the active one in the signed body of each call. Here the middleware only checks that what it
was sent is whole and harmless before running it, for that workspace only:

    the program matches the endpoint;  sha256 is the canonical hash of content;  an approver is named;
    content carries no LM configuration (an artifact never chooses a model);  the state fits the program.

Built modules are kept by (tenant, program, sha256), most recent 64, so an artifact is not rebuilt on
every step and never served to another workspace.
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

import dspy

from .artifacts import LockEntry, _has_lm_state, content_hash
from .programs import PROGRAMS
from .schemas import TenantArtifact

log = logging.getLogger("agentmw.tenant_artifacts")


class ArtifactInvalid(Exception):
    pass


def check(program: str, art: TenantArtifact) -> None:
    if art.program != program:
        raise ArtifactInvalid(f"the artifact is for {art.program}, not {program}")
    if content_hash(art.content) != art.sha256:
        raise ArtifactInvalid("sha256 is not the canonical hash of the artifact's content")
    if not LockEntry(art.id, art.version, art.sha256, art.approvedBy, art.approvedAt).approved:
        raise ArtifactInvalid("the artifact names no approver")
    if _has_lm_state(art.content):
        raise ArtifactInvalid("the artifact carries LM configuration; artifacts may not choose a model")


class TenantModules:
    def __init__(self, size: int = 64):
        self._cache: OrderedDict[tuple[str, str, str], dspy.Module] = OrderedDict()
        self._size = size
        self._lock = threading.Lock()

    def get(self, tenant: str, program: str, art: TenantArtifact) -> dspy.Module:
        check(program, art)
        key = (tenant, program, art.sha256)
        with self._lock:
            m = self._cache.get(key)
            if m is not None:
                self._cache.move_to_end(key)
                return m
        m = PROGRAMS[program].module()
        try:
            m.load_state(art.content)
        except Exception as e:
            raise ArtifactInvalid(f"the artifact's state does not fit {program} ({type(e).__name__})") from None
        with self._lock:
            self._cache[key] = m
            while len(self._cache) > self._size:
                self._cache.popitem(last=False)
        return m


@dataclass
class Job:
    id: str
    tenant: str
    program: str
    status: str = "running"            # running | succeeded | failed
    started: float = field(default_factory=time.time)
    finished: float | None = None
    result: dict[str, Any] | None = None
    error: str | None = None

    def public(self) -> dict[str, Any]:
        out: dict[str, Any] = {"job": self.id, "program": self.program, "status": self.status,
                               "seconds": round((self.finished or time.time()) - self.started, 1)}
        if self.result is not None:
            out["result"] = self.result
        if self.error:
            out["error"] = self.error
        return out


class Jobs:
    """In-process optimise jobs: one running per workspace, `concurrency` across workspaces, the most recent
    64 kept. A restart loses them; the core marks such a run failed and may start it again."""

    def __init__(self, concurrency: int = 2, keep: int = 64):
        self._jobs: OrderedDict[str, Job] = OrderedDict()
        self._lock = threading.Lock()
        self.concurrency, self.keep = concurrency, keep

    def start(self, tenant: str, program: str) -> Job | str:
        with self._lock:
            running = [j for j in self._jobs.values() if j.status == "running"]
            if any(j.tenant == tenant for j in running):
                return "job_running"
            if len(running) >= self.concurrency:
                return "optimizer_busy"
            job = Job(secrets.token_hex(16), tenant, program)
            self._jobs[job.id] = job
            while len(self._jobs) > self.keep:
                oldest = next(iter(self._jobs))
                if self._jobs[oldest].status == "running":
                    break
                self._jobs.pop(oldest)
            return job

    def get(self, tenant: str, job_id: str) -> Job | None:
        with self._lock:
            j = self._jobs.get(job_id)
            return j if j is not None and j.tenant == tenant else None

    def finish(self, job: Job, result: dict[str, Any] | None = None, error: str | None = None) -> None:
        with self._lock:
            job.result, job.error = result, error
            job.status = "failed" if error else "succeeded"
            job.finished = time.time()
