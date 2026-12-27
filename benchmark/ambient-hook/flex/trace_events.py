"""Allowlisted, per-draft evidence for future runs. No original messages or command strings."""
from collections import Counter
from datetime import datetime
import json
from pathlib import Path
import re

FIELDS = set("""
name on project listen handler prompt target stdout program command args event type
inputs text model mode run thinkingLevel wakeEvent source triggerScript dynamicPrompt
projectPath targetRunId version interval description compact planner
""".split())
CODES = set("""
invalid_command unknown_hook check_unavailable
missing_on invalid_on invalid_listener invalid_program invalid_prompt invalid_target
missing_action unknown_field invalid_json missing_script invalid_project listener_start
missing_manifest definition_too_large duplicate_field invalid_field
invalid_model invalid_name paused receiver_error receiver_pending invalid_file
""".split())
STATUS = {"active", "paused", "finished", "inactive", "pending", "invalid", "error"}
ROUTE = {"new-direct", "new-compile", "existing", "current"}
TRANSPORT = {"stdout", "http"}


class SessionPath(type(Path())):
    """Protect the frozen readers that use splitlines() instead of JSONL's LF boundary.

    These three valid JSON string characters also count as line breaks to Python.
    Escape them in memory only, so json.loads returns the original text for privacy checks.
    """
    def read_text(self, *args, **kwargs):
        data = super().read_text(*args, **kwargs)
        if self.suffix == ".jsonl" and self.parent.parent.name == "sessions":
            return data.translate({0x85: r"\u0085", 0x2028: r"\u2028", 0x2029: r"\u2029"})
        return data


def definition(value):
    """Never emit user-selected keys, selectors, script names, argument or target values."""
    shape = {"fields": sorted(FIELDS.intersection(value)), "unknown": len(value.keys() - FIELDS)}
    listen = value.get("listen", [])
    specs = listen if isinstance(listen, list) else [listen]
    shape["listen"] = []
    for spec in specs[:16]:
        if isinstance(spec, str):
            shape["listen"].append("script")
        elif isinstance(spec, dict):
            shape["listen"].append(sorted(FIELDS.intersection(spec)))
        else:
            shape["listen"].append("invalid")
    return shape


def report(text):
    # bash may add a prefix, a non-zero exit suffix or unrelated JSON on other lines.
    for start in re.finditer(r"(?m)^[^{\n]*\{", text):
        try:
            obj, _ = json.JSONDecoder().raw_decode(text, start.end() - 1)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get("format") != "v1":
            continue
        status = obj.get("status")
        if not isinstance(status, str) or status not in STATUS:
            continue
        result = {"status": status, "format": "v1"}
        for key, allowed in (("code", CODES), ("defaultTarget", ROUTE),
                             ("targetMode", {"direct", "compile"}),
                             ("onEmptyHandlerOutput", {"finish", "use-default-prompt"})):
            if isinstance(obj.get(key), str) and obj[key] in allowed:
                result[key] = obj[key]
        if isinstance(obj.get("path"), str):
            # Drop filter keys, input aliases and other untrusted portions.
            parts = re.findall(r"\.([\w-]+)|(\[\d+\])", obj["path"])
            result["path"] = "$" + "".join("[]" if index else "." + (k if k in FIELDS else "?")
                                             for k, index in parts[:10])
        for key in ("hasPrompt", "hasHandler", "retryable", "handlerCanOverrideTarget", "hasTriggerScript",
                    "eventsTruncated", "listenerTransportsTruncated"):
            if isinstance(obj.get(key), bool):
                result[key] = obj[key]
        if type(obj.get("listenerCount")) is int:
            result["listenerCount"] = obj["listenerCount"]
        if isinstance(obj.get("listenerTransports"), list):
            result["listenerTransports"] = [v if isinstance(v, str) and v in TRANSPORT else "?"
                                            for v in obj["listenerTransports"][:16]]
        return result
    return None


def classify(call, manifest, expected, default_tag):
    args = call.get("arguments")
    if isinstance(args, dict):
        if call.get("name") in ("bash", "powershell"):
            # Match the port and Hook ID even inside a quoted command or an argv array.
            words = re.findall(r"[\w-]+", str(args.get("command", "")))
            if "--check-hook" in words:
                if any(words[i:i+3] == expected for i in range(len(words))):
                    return "command"
                return "unbound-check"
    tag = default_tag(call, manifest)
    return "syntax-check" if tag == "bash:check" else tag


def tools(backend, check, default_tag):
    """Record attempts as well as outcomes. Original call IDs stay within their session."""
    expected = check.split()[-3:]
    rows = []
    for path in (backend.base / "data/sessions").glob("*/*.jsonl"):
        if not any(s in path.name for s in backend.sessions):
            continue
        pending = {}
        with path.open(encoding="utf8") as file:
            for line in file:
                entry = json.loads(line)
                message = entry.get("message") or {}
                role = message.get("role")
                if role not in ("assistant", "toolResult"):
                    continue
                at = datetime.fromisoformat(entry["timestamp"].replace("Z", "+00:00")).timestamp()
                if at < backend.started_wall:
                    continue
                second = round(at - backend.started_wall, 3)
                if role == "assistant":
                    for call in message.get("content", []):
                        if not isinstance(call, dict) or call.get("type") != "toolCall":
                            continue
                        kind = classify(call, backend.manifest, expected, default_tag)
                        row = dict(at=second, tool=kind)
                        rows.append(row)
                        if call.get("id"):
                            pending[call["id"]] = row
                else:
                    row = pending.pop(message.get("toolCallId"), None)
                    if row is None:
                        continue
                    row.update(returned=second, ok=not message.get("isError"))
                    if row["tool"] in ("command", "unbound-check"):
                        body = message.get("content", [])
                        text = body if isinstance(body, str) else "\n".join(
                            p.get("text", "") for p in body if isinstance(p, dict) and p.get("type") == "text")
                        data = report(text)
                        if data:
                            row["report"] = data
    return sorted(rows, key=lambda v: v["at"])


def counts(rows, until):
    stats = Counter()
    for row in rows:
        if row["tool"] != "command" or row["at"] > until:
            continue
        stats["command"] += 1
        if (row.get("ok") and row["returned"] <= until and row.get("report", {}).get("status") == "active"):
            stats["seen"] += 1
    return dict(stats)


def milestones(row):
    """Activation, a model seeing a receipt, and business delivery are distinct observations."""
    trace = row.get("trace", {})
    until = trace.get("deadlineSec", float("inf"))
    times = {}
    for at, exists, status, *_ in trace.get("files", []):
        if at <= until:
            if exists:
                times.setdefault("definition", at)
            if status == "active":
                times.setdefault("active", at)
    observed = sorted((r for r in row.get("tools", []) if r["tool"] == "command"
                       and "report" in r and r["returned"] <= until), key=lambda r: r["returned"])
    for tool in observed:
        at = tool["returned"]
        times.setdefault("firstReport", at)
        if tool["report"]["status"] == "invalid":
            times.setdefault("invalidReport", at)
        elif tool["report"]["status"] == "active" and tool["ok"]:
            times.setdefault("activeReport", at)
            if "invalidReport" in times:
                times.setdefault("activeAfterInvalid", at)
    if "authorSec" in row:
        times["authorDone"] = row["authorSec"]
    for phase, at in row.get("timeline", []):
        if phase in ("before-events", "done"):
            times[phase] = at
    return times
