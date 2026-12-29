"""Validate private traces, then emit only usage, test outcomes and harness metadata."""
import argparse
import json
import math
from pathlib import Path
import re
from run import MODEL, read_jsonl, schedule

PI_KEYS = ("input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens")
CX_KEYS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens",
           "output_tokens", "reasoning_output_tokens", "total_tokens")
STOCK = {"read", "edit", "write", "bash"}
CODEX_EXEC = {"type": "custom_tool_call", "name": "exec"}


def require(value, message):
    if not value:
        raise ValueError(message)


def elapsed_seconds(row):
    """Use the runner's monotonic subprocess duration at millisecond precision."""
    value = row.get("seconds")
    require(type(value) in (int, float) and math.isfinite(value) and value > 0
            and round(value, 3) == value, "Missing or invalid session seconds")
    return value


def usage_only(data, keys):
    result = {k: data[k] for k in keys}
    require(all(type(v) is int and v >= 0 for v in result.values()), "invalid counters")
    return result


def check_codex_tools(tools):
    require(isinstance(tools, list) and all(t == CODEX_EXEC for t in tools),
            "Expected only Codex custom_tool_call / exec entries")


def codex_tools(records):
    """Project only the ordered tool type and name, keeping private IDs local."""
    tools, seen, pending = [], set(), set()
    for record in records:
        if record["type"] != "response_item":
            continue
        item = record["payload"]
        kind = item["type"]
        if kind in ("message", "reasoning", "additional_tools"):
            continue
        call_id = item.get("call_id")
        require(isinstance(call_id, str) and call_id, "Missing Codex tool call ID")
        if kind == "custom_tool_call_output":
            require(call_id in pending, "Unexpected Codex tool result")
            pending.remove(call_id)
            continue
        require(kind == "custom_tool_call", "Unexpected Codex response item type")
        require(call_id not in seen, "Duplicate Codex tool call")
        seen.add(call_id)
        pending.add(call_id)
        tools.append({"type": kind, "name": item.get("name")})
    require(not pending, "Missing Codex tool result")
    check_codex_tools(tools)
    return tools


def codex(root, events):
    files = list(root.glob("rollout-*.jsonl"))
    require(len(files) == 1, "expected one Codex rollout")
    records = list(read_jsonl(files[0]))
    contexts = [r["payload"] for r in records if r["type"] == "turn_context"]
    require(contexts and all((c["model"], c["effort"]) == (MODEL, "low") for c in contexts),
            "unexpected Codex model or effort")
    calls, seen, totals = [], set(), dict.fromkeys(CX_KEYS, 0)
    for record in records:
        if record["type"] != "token_usage_record":
            continue
        item = record["payload"]
        rid = item["response_id"]
        require(item["model"] == MODEL and rid and rid not in seen, "bad Codex response")
        seen.add(rid)
        usage = usage_only(item["usage"], CX_KEYS)
        require(usage["total_tokens"] == usage["input_tokens"] + usage["output_tokens"] > 0,
                "inconsistent Codex counters")
        for key in CX_KEYS:
            totals[key] += usage[key]
        require(totals == usage_only(item["thread_token_usage"], CX_KEYS), "rollout mismatch")
        calls.append(usage)
    turns = [row["usage"] for row in events if row["type"] == "turn.completed"]
    require(calls and len(turns) == 1 and all(turns[0][k] == totals[k] for k in CX_KEYS[:-1]),
            "CLI total mismatch")
    require(not any(e["type"] in ("error", "turn.failed") for e in events), "Codex error")
    return dict(source="token_usage_record", calls=calls, top_level_tools=codex_tools(records))


def pi(root, events, arm, archive=False):
    require(not any(e["type"] in ("extension_error", "error") for e in events), "Pi error")
    retries = sum(e["type"] == "auto_retry_start" for e in events)
    require(not retries or archive, "Pi retry: keep this matched block in the archive")
    missing = []
    msgs = [e["message"] for e in events if e["type"] == "message_end"]
    assistants = [m for m in msgs if m["role"] == "assistant"]
    require(assistants and assistants[-1]["stopReason"] == "stop", "missing final answer")
    seen, calls, tools = set(), [], set()
    for m in msgs:
        if m["role"] == "system":
            tools.difference_update(m.get("toolsRemoved", []))
            tools.update(t["name"] for t in m.get("toolsAdded", []))
    expected = STOCK.copy()
    if arm in ("direct", "no-search", "pi-only"):
        expected.add("codemode")
    if arm in ("direct", "no-code"):
        expected.add("web_search")
    require(tools == expected, f"{arm} had unexpected tools {tools}")
    for m in assistants:
        require((m["provider"], m["model"], m["thinkingLevel"], m["providerThinkingLevel"]) ==
                ("openai-codex", MODEL, "low", "low"), "wrong model or effort")
        if archive and m["stopReason"] == "error" and m.get("errorMessage") == "WebSocket error":
            usage = usage_only(m["usage"], [k for k in PI_KEYS if k in m["usage"]])
            require(not any(usage.values()), "Unexpected nonzero error counts")
            missing.append(dict(after=len(calls), error="WebSocket error", reported=usage))
            continue
        require(m["stopReason"] in ("toolUse", "stop"), "incomplete response")
        rid = m["responseId"]
        require(rid and rid not in seen, "missing or duplicate response ID")
        seen.add(rid)
        u = usage_only(m["usage"], PI_KEYS)
        require(u["input"] + u["output"] + u["cacheRead"] + u["cacheWrite"] == u["totalTokens"] > 0,
                "inconsistent Pi counters")
        calls.append(u)
    result = dict(source="message_end.assistant", tools=sorted(tools), calls=calls)
    if archive:
        require(retries == len(missing), "Unaccounted retry")
        result["unmetered"] = missing
    if arm == "pi-only":
        settings = json.loads((root/"settings.json").read_text())
        require(settings == {"codemode": {"mode": "only"}, "defaultTools": ["+codemode"]}, "Pi mode mismatch")
        require(any(m.get("sections", {}).get("codemode") for m in msgs if m["role"] == "system"),
                "Missing Pi script tool listing")
        require(all(b["name"] == "codemode" for msg in assistants
                    for b in msg["content"] if b["type"] == "toolCall"), "Unexpected top-level tool")
        mode = "only"
    if arm not in ("pi", "pi-only"):
        meta = json.loads((root / "meta.json").read_text())
        mode = "only" if "codemode" in expected else "off"
        require(meta["success"] and meta["code_mode"] == mode and set(meta["system_tools"]) == expected,
                "wrong Direct mode")
        stats = meta["stats"]
        require(stats["assistantMessages"] == len(calls) + len(missing), "RPC count mismatch")
        for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"):
            require(stats["tokens"]["total" if k == "totalTokens" else k] == sum(c[k] for c in calls),
                    "RPC usage mismatch")
    if arm != "pi":
        scripts = [e["args"]["code"] for e in events
                   if e["type"] == "tool_execution_start" and e["toolName"] == "codemode"]
        result.update(code_mode=mode, scripts=len(scripts),
                      scripts_with_api=sum(bool(re.search(r"\bapi\s*\(", s)) for s in scripts),
                      web_search_runs=sum(e["type"] == "tool_execution_start" and e["toolName"] == "web_search"
                                          for e in events))
    return result


def extract(root, index, task, rep, arm, archive=False):
    result = json.loads((root / "result.json").read_text())
    require((result["order"], result["task"], result["repetition"], result["harness"]) ==
            (index, task["id"], rep, arm), "cell mismatch")
    require((root / "prompt.txt").read_text() == task["prompt"], "prompt mismatch")
    require(type(result["passed"]) is bool and re.fullmatch("[0-9a-f]{40}", result["fixture_tree"]),
            "invalid verification data")
    events = list(read_jsonl(root / "events.jsonl"))
    data = codex(root, events) if arm == "codex" else pi(root, events, arm, archive)
    return dict(cell=index, task=task["id"], repetition=rep, harness=arm, model=MODEL, effort="low",
                fixture_tree=result["fixture_tree"], passed=result["passed"], **data, seconds=elapsed_seconds(result))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("private", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--diagnostics", action="store_true")
    ap.add_argument("--pi-only", type=Path, help="Additional Pi Code Mode only runs, cells 43 to 51")
    ap.add_argument("--work", type=Path, help="Optional fixture diffs and read answers. Review before publishing.")
    ap.add_argument("--replacement", type=Path, help="Private directory of fully re-run matched default triples")
    ap.add_argument("--archive", type=Path, help="Preserve original triples in this file")
    args = ap.parse_args()
    if bool(args.archive) != bool(args.replacement):
        ap.error("Supply --archive with --replacement")
    old = []
    swapped = set()
    artifacts = []
    rows = []
    for i, (task, rep, arm) in enumerate(schedule(), 1):
        if i > 42 and not args.pi_only:
            break
        if i > 27 and not (args.diagnostics or args.pi_only):
            break
        root = (args.pi_only if i > 42 else args.private) / f'{i:02d}-{task["id"]}-{rep}-{arm}'
        if args.replacement and (args.replacement/root.name).is_dir():
            require(i <= 27, "Only replace a complete default block")
            swapped.add(i)
            original = extract(root, i, task, rep, arm, archive=True)
            original["patch"] = (root / "changes.patch").read_text()
            if task["id"] == "read":
                original["answer"] = (root / "final.txt").read_text().strip()
            old.append(original)
            root = args.replacement/root.name
        rows.append(extract(root, i, task, rep, arm))
        if args.work:
            artifact = {"cell": i, "patch": (root/"changes.patch").read_text()}
            if task["id"] == "read":
                artifact["answer"] = (root/"final.txt").read_text().strip()
            artifacts.append(artifact)
    require(len({row["fixture_tree"] for row in rows}) == 1, "initial trees differ")
    if args.archive:
        require(swapped, "No replacement cells")
        for start in range(1, 28, 3):
            block = set(range(start, start + 3))
            if block & swapped:
                require(block <= swapped, "Incomplete replacement block")
                require(any(r.get("unmetered") for r in old if r["cell"] in block), "No lost usage")
        args.archive.write_text("".join(json.dumps(a, separators=(",", ":")) + "\n" for a in old))
    if args.work:
        args.work.write_text("".join(json.dumps(a, separators=(",", ":")) + "\n" for a in artifacts))
    args.output.write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows))


if __name__ == "__main__":
    main()
