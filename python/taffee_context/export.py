"""Export one published snapshot as static files a website can draw: graph.json, meta.json and sequences.json.

The graph is rebuilt from the database with the same function the MCP server uses (rebuild_graph), so the picture and
the MCP answers describe the same snapshot. Community names and god nodes come from Graphify's own LLM-free code.

Nothing is written unless every string in both files passes check_portable: no build-machine paths, no private IP
addresses, and none of the operator's extra forbidden terms (machine names, user names), which are passed in a local
file and never committed.

    python -m taffee_context.export --out <dir> --repo taffee-core [--repo ...] [--commit <sha>] [--forbid-file <f>]
    python -m taffee_context.export --out <dir> --all

Needs NEO4J_URI, NEO4J_USER and NEO4J_PASSWORD; it reads through the read-only view and never writes to the database.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA = "taffee-context/graph-export/1"
GOD_NODES = 20
SURPRISES = 10

# Strings that mean something from the build machine leaked into the export.
_MACHINE_PATH = re.compile(r"(^|[\s\"'(=])(/Users/|/home/|/root/|/private/|/tmp/|/var/|/state/|/srv/|/opt/|~/|[A-Za-z]:\\)")
_PRIVATE_IP = re.compile(r"\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b")


class ExportError(ValueError):
    """The snapshot cannot be exported, or the export would carry something it must not."""


def rebuild_graph(store: Any, repo: str, sha: str):
    """Rebuild the graph.json graph for one snapshot from the database, exactly as graphify's loader would hold it.
    The loader keeps each original node and link object (nativePropertiesJson) and its position (nativeOrder)."""
    from networkx.readwrite import json_graph

    data = store.read_graph(repo, sha)
    nodes, edges = data["nodes"], data["edges"]
    if any(n["p"] is None for n in nodes) or any(e["p"] is None for e in edges):
        raise ExportError("this snapshot has no native graph properties; it cannot be rebuilt")
    nodes.sort(key=lambda n: (n["ord"], n["id"]))
    edges.sort(key=lambda e: e["ord"])
    links = []
    for e in edges:
        link = json.loads(e["p"])
        if e.get("args") is not None:  # a call's arguments as written, captured at ingestion (not a Graphify field)
            link["call_args"] = e["args"]
        links.append(link)
    G = json_graph.node_link_graph({"directed": True, "multigraph": False, "graph": {},
                                    "nodes": [json.loads(n["p"]) for n in nodes], "links": links}, edges="links")
    G.graph["_logical_directed"] = False
    G.graph["_learning_overlay"] = {}
    return G


def _line(location: Any) -> int | None:
    """Graphify stores locations as 'L42'; return 42, or None when there is no line."""
    m = re.fullmatch(r"L(\d+)", str(location or ""))
    return int(m.group(1)) if m else None


def _communities(G) -> dict[int, list[str]]:
    """Community id to member node ids, from the community each node carries."""
    out: dict[int, list[str]] = {}
    for nid, d in G.nodes(data=True):
        c = d.get("community")
        if c is None or c == "":
            continue
        out.setdefault(int(c), []).append(nid)
    return out


def _plain(row: dict[str, Any]) -> dict[str, Any]:
    """Keep only scalar fields of a Graphify result row, so nothing unexpected is carried along."""
    return {k: v for k, v in row.items() if isinstance(v, (str, int, float, bool)) or v is None}


def _commit_date(store: Any, repo: str, sha: str) -> str | None:
    """The commit time recorded for this snapshot, from the ready-snapshot listing."""
    offset = 0
    while True:
        total, rows = store.list_repos_page(repo, 100, offset, True)
        for r in rows:
            if r.get("repo") == repo and r.get("commit") == sha:
                return str(r.get("committed")) if r.get("committed") is not None else None
        offset += len(rows)
        if not rows or offset >= total:
            return None


def build_export(store: Any, repo: str, commit: str | None = None, exported_at: str | None = None,
                 graphify_version: str | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (graph, meta) for one ready snapshot. Raises ExportError, or NotFound for an unknown repo or commit."""
    from graphify.analyze import god_nodes, surprising_connections
    from graphify.cluster import label_communities_by_hub, score_all

    sha = store.resolve_snapshot(repo, commit)
    G = rebuild_graph(store, repo, sha)
    communities = _communities(G)
    names = label_communities_by_hub(G, communities)
    cohesion = score_all(G, communities)

    nodes = sorted(({"id": nid, "label": str(d.get("label") or nid), "kind": d.get("file_type") or "",
                     "file": d.get("source_file") or "", "line": _line(d.get("source_location")),
                     "community": None if d.get("community") in (None, "") else int(d["community"]),
                     "degree": G.degree(nid)} for nid, d in G.nodes(data=True)), key=lambda n: n["id"])
    edges = sorted(({"source": a, "target": b, "relation": d.get("relation") or "",
                     "confidence": d.get("confidence") or ""} for a, b, d in G.edges(data=True)),
                   key=lambda e: (e["source"], e["target"], e["relation"]))
    for n in nodes:  # the file a node comes from must be a path inside the repository
        f = n["file"]
        if f and (f.startswith("/") or f.startswith("~") or ".." in f.split("/") or re.match(r"[A-Za-z]:[\\/]", f)):
            raise ExportError(f"node {n['id']!r} has a file outside the repository: {f!r}")

    comm_rows = sorted(({"id": cid, "name": names.get(cid, f"Community {cid}"), "size": len(members),
                         "cohesion": round(float(cohesion.get(cid, 0.0)), 4)} for cid, members in communities.items()),
                       key=lambda c: (-c["size"], c["id"]))
    graph = {
        "schema": SCHEMA,
        "repo": repo,
        "commit": sha,
        "nodes": nodes,
        "edges": edges,
        "communities": comm_rows,
        "godNodes": [_plain(r) for r in god_nodes(G, GOD_NODES)],
        "surprisingConnections": [_plain(r) for r in surprising_connections(G, communities, SURPRISES)],
    }
    stats = store.stats(repo, sha)
    meta = {
        "schema": SCHEMA,
        "repo": repo,
        "commit": sha,
        "commitShort": sha[:7],
        "commitDate": _commit_date(store, repo, sha),
        "nodes": len(nodes),
        "edges": len(edges),
        "communities": len(comm_rows),
        "chunks": stats.get("chunks"),
        # Pinned by this commit but not part of its graph: path, exact commit and URL only.
        "submodules": [{"path": m["path"], "commit": m["commit"], "url": m["url"]} for m in stats.get("submodules") or []],
        "graphifyVersion": graphify_version,
        "exportedAt": exported_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    return graph, meta


def check_portable(doc: Any, forbidden: list[str] | None = None) -> list[str]:
    """Every string in doc that looks like it came from the build machine, as 'path: value' lines. Empty means clean."""
    terms = [t.lower() for t in (forbidden or []) if t.strip()]
    problems: list[str] = []

    def walk(v: Any, where: str) -> None:
        if isinstance(v, dict):
            for k, x in v.items():
                walk(k, f"{where}.<key>")
                walk(x, f"{where}.{k}")
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, f"{where}[{i}]")
        elif isinstance(v, str):
            low = v.lower()
            if _MACHINE_PATH.search(v) or _PRIVATE_IP.search(v) or any(t in low for t in terms):
                problems.append(f"{where}: {v[:120]!r}")

    walk(doc, "$")
    return problems


SEQ_DEPTH, SEQ_STEPS = 2, 25


def build_sequences(store: Any, repo: str, commit: str, forbidden: list[str] | None = None) -> dict[str, Any]:
    """Call sequences for every function outside tests that calls something, made by the same code as the MCP tool
    call_sequence (depth 2, at most 25 calls), so a page shows exactly what an agent would get.

    Compact: steps are [from, to, line, depth, flag, args] with flag 0 = call, 1 = again (not expanded), 2 = recursion,
    and args the call's arguments as written at the call site (captured at ingestion; null when not captured).
    Argument text that fails the portability check is left out and counted, never exported.
    lifelines maps each node that appears to [participant key, participant label]."""
    from .sequence import NOTE, call_sequence, calls_of, is_test_path

    G = rebuild_graph(store, repo, commit)
    dropped = 0
    seqs: dict[str, list] = {}
    lifelines: dict[str, list] = {}
    truncated = []
    for nid, d in sorted(G.nodes(data=True), key=lambda x: str(x[0])):
        f = str(d.get("source_file") or "")
        if d.get("file_type") == "rationale" or is_test_path(f) or not calls_of(G, nid):
            continue
        seq = call_sequence(G, nid, SEQ_DEPTH, SEQ_STEPS)
        rows = []
        for st in seq["steps"]:
            args = st.get("args")
            if args and check_portable(args, forbidden):
                args, dropped = None, dropped + 1
            rows.append([st["from"], st["to"], st["line"], st["depth"], 2 if st["recursive"] else 1 if st["repeat"] else 0, args])
        seqs[nid] = rows
        if seq["truncated"]:
            truncated.append(nid)
        for x, info in seq["nodes"].items():
            lifelines.setdefault(x, [info["lifeline"], next(p["label"] for p in seq["participants"] if p["key"] == info["lifeline"])])
    return {"schema": SCHEMA, "repo": repo, "commit": commit, "depth": SEQ_DEPTH, "maxSteps": SEQ_STEPS, "note": NOTE,
            "lifelines": lifelines, "sequences": seqs, "truncated": truncated,
            "argumentsLeftOut": dropped}


def _dump(doc: dict[str, Any]) -> bytes:
    """Stable bytes: same snapshot, same file."""
    return (json.dumps(doc, ensure_ascii=False, separators=(",", ":"), sort_keys=False) + "\n").encode("utf-8")


def write_export(out_dir: Path, graph: dict[str, Any], meta: dict[str, Any], forbidden: list[str] | None = None,
                 sequences: dict[str, Any] | None = None) -> Path:
    """Check every file, then write <out_dir>/<repo>/graph.json, meta.json and (when given) sequences.json.
    Writes nothing if a check fails."""
    problems = check_portable(graph, forbidden) + check_portable(meta, forbidden) + \
        (check_portable(sequences, forbidden) if sequences is not None else [])
    if problems:
        shown = "\n  ".join(problems[:20])
        raise ExportError(f"{meta['repo']}: {len(problems)} string(s) look like build-machine data; nothing written:\n  {shown}")
    body = _dump(graph)
    meta = {**meta, "graphSha256": hashlib.sha256(body).hexdigest(), "graphBytes": len(body)}
    target = out_dir / meta["repo"]
    target.mkdir(parents=True, exist_ok=True)
    (target / "graph.json").write_bytes(body)
    (target / "meta.json").write_bytes((json.dumps(meta, ensure_ascii=False, indent=1) + "\n").encode("utf-8"))
    if sequences is not None:
        (target / "sequences.json").write_bytes(_dump(sequences))
    return target


def _read_forbidden(path: str | None) -> list[str]:
    """One term per line; blank lines and lines starting with # are skipped."""
    if not path:
        return []
    return [ln.strip() for ln in Path(path).read_text().splitlines() if ln.strip() and not ln.lstrip().startswith("#")]


def main(argv: list[str] | None = None) -> int:
    """Export the named repos (or every ready repo) and print one line per repo."""
    from importlib.metadata import PackageNotFoundError, version

    from .storage import open_read_store

    p = argparse.ArgumentParser(prog="python -m taffee_context.export", description=__doc__.split("\n\n")[0])
    p.add_argument("--out", required=True, help="output folder; each repo gets <out>/<repo>/graph.json and meta.json")
    p.add_argument("--repo", action="append", default=[], help="repo id to export (repeatable)")
    p.add_argument("--all", action="store_true", help="export every repo that has a ready snapshot")
    p.add_argument("--commit", help="commit or prefix (only with one --repo); default is the newest ready snapshot")
    p.add_argument("--forbid-file", help="local file of extra forbidden terms, one per line (machine and user names)")
    a = p.parse_args(argv)
    if bool(a.repo) == a.all:
        p.error("give --repo (one or more) or --all")
    if a.commit and len(a.repo) != 1:
        p.error("--commit needs exactly one --repo")
    try:
        gv = version("graphifyy")
    except PackageNotFoundError:
        gv = None
    forbidden = _read_forbidden(a.forbid_file)
    store = open_read_store()
    failed = 0
    try:
        repos = a.repo
        if a.all:
            total, rows = store.list_repos_page("", 100, 0, False)
            repos = [r["repo"] for r in rows]
            if total > len(repos):
                raise ExportError(f"{total} repos are ready; --all handles at most 100, name them with --repo")
        exported_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for repo in repos:
            try:
                graph, meta = build_export(store, repo, a.commit, exported_at, gv)
                seqs = build_sequences(store, repo, meta["commit"], forbidden)
                meta["sequences"] = len(seqs["sequences"])
                target = write_export(Path(a.out), graph, meta, forbidden, seqs)
                print(f"{repo} @ {meta['commitShort']}: {meta['nodes']} nodes, {meta['edges']} edges, "
                      f"{meta['communities']} communities, {meta['sequences']} call sequences -> {target}")
            except ValueError as e:  # ExportError, NotFound, Ambiguous
                failed += 1
                print(f"{repo}: FAILED: {e}", file=sys.stderr)
    finally:
        store.close()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
