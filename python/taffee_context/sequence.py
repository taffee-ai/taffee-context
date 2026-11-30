"""Call sequences reconstructed from the code graph: which functions a function calls, in source order, a few levels deep.

This is static: the order comes from the line of each call in the source, not from a recorded run. Branches, loops and
error paths are not distinguished; calls made through dynamic dispatch or closures that Graphify does not record are
missing; two calls from one function to the same target appear once (the graph keeps one edge per pair).

Used by the MCP tool `call_sequence` and by the static export (sequences.json), so agents and the website see the same
sequence for the same snapshot.
"""
from __future__ import annotations

import re
from typing import Any

NOTE = "Order from source lines, not a recorded run. Branches, loops and error paths are not shown."
MAX_DEPTH = 4
_TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec|testing)/|(^|/)test_[^/]*$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$")


def is_test_path(path: str) -> bool:
    """True for files in test folders or named like tests (test_x.py, x_test.go, x.test.ts, x.spec.ts)."""
    return bool(_TEST_PATH.search(path or ""))
MAX_STEPS = 60


def _line(location: Any) -> int | None:
    m = re.fullmatch(r"L(\d+)", str(location or ""))
    return int(m.group(1)) if m else None


def _rel(data: dict) -> str:
    return str(data.get("relation") or "")


def calls_of(G, nid: str) -> list[tuple[int | None, str]]:
    """Outgoing calls of a node as (call-site line, target), in source order. Unknown lines sort last."""
    out = [(_line(d.get("source_location")), t) for _, t, d in G.out_edges(nid, data=True) if _rel(d) == "calls"]
    return sorted(out, key=lambda x: (x[0] is None, x[0] or 0, str(G.nodes[x[1]].get("label") or x[1])))


def lifeline(G, nid: str) -> tuple[str, str]:
    """The participant a node belongs to: its class for a method, else its file. Returns (key, label)."""
    for s, _, d in G.in_edges(nid, data=True):
        if _rel(d) == "method":
            return f"class:{s}", str(G.nodes[s].get("label") or s)
    f = str(G.nodes[nid].get("source_file") or "")
    if not f:
        return "external", "(outside the repo)"
    return f"file:{f}", f.rsplit("/", 1)[-1]


def _call_count(G, nid: str) -> int:
    return sum(1 for _, _, d in G.out_edges(nid, data=True) if _rel(d) == "calls")


def _members(G, nid: str) -> list[str]:
    """Methods of a class, or symbols a file contains."""
    return [t for _, t, d in G.out_edges(nid, data=True) if _rel(d) in ("method", "contains")]


def best_start(G, nid: str) -> str | None:
    """A node to start a sequence from. A function that calls something starts at itself; a class or a file starts
    at its member that calls the most. None if nothing there calls anything."""
    if _call_count(G, nid):
        return nid
    members = [m for m in _members(G, nid) if _call_count(G, m)]
    if not members:
        return None
    return max(members, key=lambda m: (_call_count(G, m), G.degree(m), str(m)))


def resolve(G, symbol: str) -> list[str]:
    """Nodes a symbol names, best first: exact id, then exact label (case matters first, also with "()" added), then a
    case-insensitive label. Among equal matches, code that calls something comes before anything else."""
    s = symbol.strip()
    if s in G:
        return [s]
    names = {s, s + "()", "." + s + "()"}
    exact = [n for n, d in G.nodes(data=True) if str(d.get("label") or "") in names]
    low = s.lower()
    loose = [n for n, d in G.nodes(data=True) if n not in exact and str(d.get("label") or "").lower().rstrip("()").lstrip(".") == low.rstrip("()").lstrip(".")]

    def rank(n):
        start = best_start(G, n)
        return (start is None, -_call_count(G, start) if start else 0, -G.degree(n), str(n))
    return sorted(exact, key=rank) + sorted(loose, key=rank)


def call_sequence(G, start: str, depth: int = 2, max_steps: int = 25) -> dict[str, Any]:
    """The calls made from `start`, depth-first in source order, up to `depth` levels and `max_steps` calls.
    A function already expanded is shown once more as a repeat and not expanded again; a call back into a function
    on the current path is marked as recursion. Each call carries its arguments as written at the call site
    (`args`, captured at ingestion; None when they were not captured)."""
    depth = max(1, min(MAX_DEPTH, int(depth)))
    max_steps = max(1, min(MAX_STEPS, int(max_steps)))
    steps: list[dict[str, Any]] = []
    expanded: set[str] = {start}
    truncated = False

    def visit(nid: str, level: int, path: tuple[str, ...]) -> None:
        nonlocal truncated
        for line, target in calls_of(G, nid):
            data = G.get_edge_data(nid, target) or {}
            if len(steps) >= max_steps:
                truncated = True
                return
            recursive = target in path
            repeat = not recursive and target in expanded
            steps.append({"from": nid, "to": target, "line": line, "depth": level, "repeat": repeat, "recursive": recursive,
                          "args": data.get("call_args")})
            if not (recursive or repeat) and level < depth and _call_count(G, target):
                expanded.add(target)
                visit(target, level + 1, path + (target,))

    visit(start, 1, (start,))
    involved = [start] + [x for st in steps for x in (st["from"], st["to"])]
    nodes, participants, seen = {}, [], set()
    for nid in involved:
        if nid in nodes:
            continue
        key, label = lifeline(G, nid)
        d = G.nodes[nid]
        nodes[nid] = {"label": str(d.get("label") or nid), "file": str(d.get("source_file") or ""),
                      "line": _line(d.get("source_location")), "lifeline": key}
        if key not in seen:
            seen.add(key)
            participants.append({"key": key, "label": label})
    return {"start": start, "depth": depth, "participants": participants, "nodes": nodes, "steps": steps,
            "truncated": truncated, "note": NOTE}


def as_text(seq: dict[str, Any], header: str) -> str:
    """The sequence as indented lines, for agents."""
    nodes = seq["nodes"]
    s = nodes[seq["start"]]
    lines = [header, f"start: {s['label']}  {s['file']}{':L' + str(s['line']) if s['line'] else ''}", seq["note"]]
    for i, st in enumerate(seq["steps"], 1):
        a, b = nodes[st["from"]], nodes[st["to"]]
        flag = "  (recursion)" if st["recursive"] else "  (again, not expanded)" if st["repeat"] else ""
        at = f"{a['file']}:L{st['line']}" if st["line"] and a["file"] else a["file"]
        callee = b["label"]
        if st.get("args") is not None:
            callee = (callee[:-2] if callee.endswith("()") else callee) + f"({st['args']})"
        lines.append(f"{i:>3}. {'  ' * (st['depth'] - 1)}{a['label']} -> {callee}   at {at}{flag}")
    if not seq["steps"]:
        lines.append("  (no calls recorded)")
    if seq["truncated"]:
        lines.append(f"... stopped at {len(seq['steps'])} calls; raise max_steps or lower depth")
    return "\n".join(lines)
