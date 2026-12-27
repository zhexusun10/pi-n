"""Current product on the 20 flex cases, with separately timed registration and delivery.

Use in a fresh process. The archived harness and its input hashes stay read-only.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time

import sample
import trace_events
import trial
from challenges import CASES

LIMIT = 300
# With no guide override this adapter calls ambientHookPrompt directly.
RENDERER = trial.BENCH / "final/render.mjs"


def render(draft, arm, description, selected=False):
    """Use the live product dialog, not a prompt reconstructed from the baseline."""
    form = {"description": description}
    if selected:
        form.update(target="续接当前 Direct", continueCurrent=True)
    result = subprocess.run(["node", str(RENDERER)],
                            input=json.dumps(dict(destination=draft, form=form)), capture_output=True,
                            encoding="utf8", check=True, timeout=40)
    text = result.stdout
    trial.require(text.startswith("Ambient Hook · " + description + "\n")
                  and draft["checkCommand"] in text and draft["definitionPath"] in text, "wrong-draft")
    return text


def audited(row, name, operation):
    """Telemetry collected in finally blocks must never replace the underlying failure."""
    try:
        return operation()
    except Exception as exc:
        row.setdefault("auditErrors", []).append([name, type(exc).__name__])
        return None


def install(observe_seconds=LIMIT, renderer=render):
    run = trial.install()
    import observe
    import sidecar

    def checks(task):
        evidence = audited(task.r, "tools", lambda: trace_events.tools(task.b, task.check, observe.tool_tag))
        if evidence is not None:
            task.r["tools"] = evidence
            return trace_events.counts(evidence, task.b.diagnostics.get("deadlineSec", float("inf")))

    # These are the two author_hook extension points in the frozen flex driver.
    trial.observe = checks
    trial.render = renderer

    class Observed(run.Observed):
        def __init__(self, raw):
            super().__init__(raw)
            self.base = trace_events.SessionPath(self.base)
            self.diagnostics = {"definition": []}

        def begin(self, manifest):
            self.started_wall = time.time()
            super().begin(manifest)

        def tick(self):
            super().tick()
            if self.started:
                audited(self.diagnostics, "definition", self.capture)

        def capture(self):
            path = self.manifest
            shape = trace_events.definition(run.read_json(path)) if path.is_file() else None
            status = self.changes[-1][2] if self.changes else "absent"
            state = None if status == "absent" else {"status": status}
            steps = self.diagnostics["definition"]
            if not steps or steps[-1][1:] != [shape, state]:
                steps.append([round(time.monotonic() - self.started, 3), shape, state])

        def settled(self, rid):
            start = time.monotonic()
            try:
                return super().settled(rid)
            except TimeoutError:
                # The ordinary timeout has already been recorded. Observe recovery only
                # for this author; never dispatch probes or give credit after the limit.
                if (observe_seconds > LIMIT and self.started and rid == self.author
                        and time.monotonic() - start >= LIMIT):
                    self.diagnostics["deadlineSec"] = round(start - self.started + LIMIT, 3)
                    self.diagnostics["afterDeadline"] = self.follow_timeout(rid, start)
                raise

        def follow_timeout(self, rid, start):
            def terminal():
                state = self.api("snapshot", runId=rid)
                return state["phase"] if state["phase"] in (
                    "completed", "paused", "needs_attention", "planning_failed", "publication_failed") else None
            try:
                phase = sidecar.until(terminal, max(0, observe_seconds - (time.monotonic() - start)))
            except TimeoutError:
                phase = "timeout"
            except Exception:
                phase = "observation-error"
            return {"outcome": phase, "at": round(time.monotonic() - self.started, 3)}

        def audit(self):
            result = audited(self.diagnostics, "profile", super().audit)
            if result is None:
                result = dict(profileOK=False, assistantRows=0, credentialShown=None,
                              directTurns=self.turns, files=self.changes)
            return {**result, **self.diagnostics}

    class Trial(run.Trial):
        def audit_privacy(self):
            audited(self.r, "privacy", super().audit_privacy)

    run.Observed = Observed
    run.Trial = Trial
    return run


def finish(row):
    # Consumers can distinguish a missing observation from a failed business probe.
    trace = row.get("trace", {})
    row["milestones"] = trace_events.milestones(row)
    if row.get("auditErrors") or trace.get("auditErrors") or sample.infrastructure(row):
        row["excluded"] = True
        row["pass"] = False
    if not row["pass"]:
        row.pop("artifact", None)
    return row


def inputs():
    """Pin the product, fixture and audit code, not the five-arm study or its ballots."""
    paths = [RENDERER, Path(__file__).resolve(), Path(trace_events.__file__).resolve(), trial.ROOT / "benchmark/run.py"]
    paths.extend(trial.ROOT / p for p in (
        "src/services/ambientHook.ts", "src/services/ambientHook.zh.txt", "src/services/ambientHookMessage.ts",
        "src/i18n/index.ts", "src/i18n/en.ts"))
    paths.extend(trial.BENCH / p for p in (
        "sidecar.py", "run.py", "observe.py", "cases.py", "program.py",
        "sol/lab.py", "sol/api_profile.py", "sol/readme.py", "sol/readme_cases.py",
        "contract/effort.js", "contract/profiles.py", "contract/measure.py", "contract/workflows.py",
        "lifecycle/experiment.py", "lifecycle/scenarios.py", "ablation300/factors.py", "ablation300/trials.py",
        "final/final_run.py", "final/listeners.py", "history/experiment_history.py",
        "flex/trial.py", "flex/sample.py", "flex/challenges.py", "flex/test_controls.py"))
    return {p.relative_to(trial.ROOT).as_posix(): sample.digest(p) for p in paths}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true", required=True, help="Use paid Luna Max Direct sessions")
    parser.add_argument("--out", type=Path, required=True, help="New, separate JSONL archive")
    parser.add_argument("--cases", nargs="+", choices=CASES, required=True)
    parser.add_argument("--observe-seconds", type=int, default=LIMIT,
                        help="Continue observation after author timeout. Scoring always stops at 300 s.")
    args = parser.parse_args()
    if len(set(args.cases)) != len(args.cases):
        parser.error("Each case runs once; use a separate archive for another repetition")
    manifest = args.out.with_suffix(".meta.json")
    if args.observe_seconds < LIMIT or args.out.suffix != ".jsonl" or args.out.exists() or manifest.exists():
        parser.error("Use a new .jsonl and .meta.json pair and observation window >= 300 s")
    binary = Path(os.environ["AMBIENT_BENCH_BINARY"]).resolve(strict=True)
    controls = sample.calibrate()
    run = install(args.observe_seconds)
    meta = dict(inputs=inputs(), binary=sample.digest(binary), profile=trial.PROFILE, seconds=LIMIT,
                observeSeconds=args.observe_seconds, cases=args.cases, controls=controls)
    sample.save(manifest, meta)
    with args.out.open("x", encoding="utf8", newline="\n") as out:
        for case in args.cases:
            row = finish(run.one("product", case, 1, {"product": "product"}))
            out.write(json.dumps(row) + "\n")
            out.flush()
            if row.get("excluded") or inputs() != meta["inputs"] or sample.digest(binary) != meta["binary"]:
                raise SystemExit("Technical hold. Preserve this archive separately.")


if __name__ == "__main__":
    main()
