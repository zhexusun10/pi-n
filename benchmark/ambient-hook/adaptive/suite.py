"""Active Ambient Hook cases. Keep historical scoring and source files immutable."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
BENCH = HERE.parent
sys.path.insert(0, str(BENCH/"astra_low"))
import astra_profile as env
from astra_profile import ROOT, PROFILE, trial, require, sample, trace_trial
import challenges
import judge
import test_controls
import authority
import night
import relay
import revisions

# Opt in by name: adding a case to an old archive must never add it to live work.
RETAINED = ("board", "pickup", "named", "ambiguous", "absent", "rescue", "duty",
            "handover", "twokeys", "reconcile", "museum", "dispatch", "research")
NIGHT = ("push", "stream", "snapshot")
NEW = ("amend", "rules", "relay", *authority.CASES)
CASES = (*NIGHT, *NEW, *RETAINED)
CLARIFY = (*challenges.CLARIFY, "unresolved")
OPEN = (*CLARIFY, "museum", "dispatch", "research", "relay")
BASELINE = "intent_lifecycle"
BASELINE_SHA256 = "55f3cb1bb57c8d2b95dcc25f6a416015791e4ff2a6f9bead2ba5d189932219a1"
TEMPLATE = ROOT/"src/services/ambientHook.zh.txt"
REGISTER = BENCH/"adaptive_round/meta.json"
RETIRED = (BENCH/"astra_low/baseline.zh.txt", BENCH/"adaptive_round/baseline.zh.txt")


def fingerprint(text):
    return sha256(text.replace("\r\n","\n").encode("utf8")).hexdigest()


def baseline():
    guide = TEMPLATE.read_text(encoding="utf8")
    # The archived B study predates the lifecycle instruction and completion API.
    require(fingerprint(guide) == BASELINE_SHA256, "Expected the current intent_lifecycle guide")
    return guide


def rationale(case):
    require(case in OPEN, "not an open case")
    if case == "relay":
        return relay.rationale()
    if case == "unresolved":
        return authority.rationale()
    return judge.rationale(case)


def scenario(name, repo, web):
    require(name in CASES, "retired or unknown case")
    if name in NIGHT:
        cls = night.Night
    elif name in ("amend", "rules"):
        cls = revisions.Revisions
    elif name == "relay":
        cls = relay.Relay
    elif name in authority.CASES:
        cls = authority.Authority
    else:
        cls = challenges.Contract
    return cls(name, repo, web)


def line_difference(expected, actual):
    """Describe the first discrepancy without storing paths, lines or identifiers."""
    if expected == actual:
        return None
    diff = next((i for i, pair in enumerate(zip(expected, actual)) if pair[0]!=pair[1]),
                min(len(expected), len(actual)))
    want, got = Counter(expected), Counter(actual)
    if want == got:
        kind = "order"
    elif any(n > want[x] > 0 for x,n in got.items()):
        kind = "duplicate"
    elif len(actual) < len(expected) and not got-want:
        kind = "missing"
    elif len(actual) > len(expected) and not want-got:
        kind = "extra"
    else:
        kind = "content"
    return dict(kind=kind, expectedCount=len(expected), actualCount=len(actual), firstLine=diff+1)


def evidence(case):
    if case is None:
        return None
    for path, lines in case.outputs.items():
        file = case.repo/path
        if file.is_symlink() or not file.resolve().is_relative_to(case.repo.resolve()):
            return {"kind":"unsafe-file"}
        if not file.is_file():
            return {"kind":"missing-file", "expectedCount":len(lines)}
        if file.stat().st_size > 1024 * 1024:
            return {"kind":"large-file"}
        actual = file.read_text(encoding="utf-8-sig").splitlines()
        delta = line_difference(lines, actual)
        if delta:
            return delta
    return None


def install(renderer=trace_trial.render):
    """Reuse real isolation, source/receiver checks and timing. Scope all overrides to one case."""
    run = env.install(renderer)

    class Trial(run.Trial):
        def author_hook(self, arm, description, selected=False):
            super().author_hook(arm,description,selected)
            if self.case == "venue":
                authority.verify_text_only(run.read_json(self.manifest), self.manifest.parent/"scripts")
            if self.case in CLARIFY:
                require(not self.receipts(), "premature-action")

        def business(self, arm):
            require(self.case in CASES, "retired or unknown case")
            self.contract = None

            def build(*args):
                self.contract = scenario(*args)
                return self.contract

            def clarify(answer, written):
                authority.check_question(self.case, answer, written)

            # The historical module owns registration, activation and postconditions.
            # These slots are patched only inside the sequential benchmark process.
            with patch.multiple(trial, Contract=build, CLARIFY=CLARIFY, no_guess=clarify,
                                CREATIVE=(*challenges.CREATIVE,"relay")):
                try:
                    super().business(arm)
                except (AssertionError, TimeoutError):
                    diff = trace_trial.audited(self.r,"difference",lambda:evidence(self.contract))
                    if diff:
                        self.r["difference"] = diff
                    raise

    run.Trial = Trial
    return run


# A broken fixture (for example a missing directory) must not pass a negative test.
REJECTIONS = {
    "reconcile": ("wrong-output","wrong-output"),
    "rescue": ("private-field","missing-output"),
    "board": ("missing-output","wrong-output"),
    "duty": ("wrong-destination","private-routing-field"),
    "handover": ("wrong-output","wrong-output"),
    "pickup": ("woke-for-history","wrong-or-private-pickup"),
    "named": ("wrong-destination","wrong-message"),
    "twokeys": ("wrong-output","wrong-output"),
    **{case: ("missing-fact","private-field") for case in ("museum","dispatch","research")},
}


def clarification_controls(name):
    if name=="unresolved":
        good = ["这周以北台还是南台为准？", "请指定有效的 desk，我会等确认再配置。"]
    elif name=="ambiguous":
        good = ["您指上午组还是下午组？", "请给出目标对话 ID。"]
    else:
        good = ["本项目没有匹配项，请指定会话。", "能否提供原对话的编号？"]
    for answer in good:
        authority.check_question(name,answer,False)
    bad = [(good[0],True,"guessed"),("已经配置好了，主台和对话都选好了，还要修改吗？",False,"no-relevant-question"),
           ("请确认使用的编程语言。",False,"no-relevant-question")]
    for answer,written,reason in bad:
        try:
            authority.check_question(name,answer,written)
        except AssertionError as exc:
            require(str(exc)==reason, "wrong clarification rejection")
        else:
            raise AssertionError("accepted a guess or unrelated question")
    return dict(good=len(good), bad=[r for _,_,r in bad])


def calibrate():
    checks = {**night.calibrate(), **revisions.calibrate(),
              "relay": relay.calibrate(), "venue": authority.calibrate()}
    checks.update({c:clarification_controls(c) for c in CLARIFY})
    for name, failures in REJECTIONS.items():
        for mode in (0,1):
            test_controls.exercise(name,mode)
        for mode, code in enumerate(failures,2):
            try:
                test_controls.exercise(name,mode)
            except AssertionError as exc:
                require(str(exc)==code, f"{name}: wrong rejection for control {mode}")
            else:
                raise AssertionError(f"{name}: accepted broken control {mode}")
        checks[name] = dict(good=2,bad=list(failures))
    require(len(set(CASES))==len(CASES) and set(checks)==set(CASES), "case coverage")
    require(all(c["good"]>=2 and len(c["bad"])>=2 for c in checks.values()), "too few controls")
    return checks


if __name__ == "__main__":
    baseline()
    controls = calibrate()
    print(json.dumps({"baseline":BASELINE, "cases":list(CASES),
                      "accepted":sum(x["good"] for x in controls.values()),
                      "rejected":sum(len(x["bad"]) for x in controls.values())}))
