"""The answer of a graph tool as data: the nodes it names and the links between them, so an agent (or the site) can
rebuild the same picture the text describes.

Every graph tool of the MCP server can answer with format="json". The node ids are the graph's own ids, the same ones
the static export (graph.json) and call_sequence use, so an answer can be joined to either without matching labels.

    {"nodes": [{"id", "label", "kind", "file", "line", "community", "role"?}],
     "edges": [{"from", "to", "relation", "confidence", "file", "line", "args"?}],
     "truncated": bool}

`role` marks the nodes the answer is about ("seed") as opposed to the ones it reached. Edges always point the way the
graph records them (caller to callee, importer to imported), whichever way the tool walked.
"""
from __future__ import annotations

from typing import Any, Iterable

MAX_NODES = 300
MAX_EDGES = 1200


def _line(loc: Any) -> int | None:
    """'L12' or '12' as 12; anything else as None."""
    s = str(loc or "").lstrip("L")
    return int(s) if s.isdigit() else None


def node_data(G, nid: str) -> dict[str, Any]:
    """One node as the JSON answer shows it."""
    d = G.nodes[nid]
    c = d.get("community")
    return {"id": nid, "label": d.get("label", nid), "kind": d.get("file_type") or d.get("type") or "",
            "file": d.get("source_file") or "", "line": _line(d.get("source_location")),
            "community": None if c is None else str(c)}


def edge_data(G, u: str, v: str) -> dict[str, Any]:
    """One recorded link u -> v as the JSON answer shows it, with the call's arguments when they were captured."""
    d = G.edges[u, v]
    out = {"from": u, "to": v, "relation": d.get("relation", ""), "confidence": d.get("confidence", ""),
           "file": d.get("source_file") or "", "line": _line(d.get("source_location"))}
    if d.get("call_args") is not None:
        out["args"] = d["call_args"]
    return out


def subgraph(G, ids: Iterable[str], *, pairs: Iterable[tuple[str, str]] | None = None, seeds: Iterable[str] = (),
             induced: bool = True, max_nodes: int = MAX_NODES, max_edges: int = MAX_EDGES) -> dict[str, Any]:
    """The nodes `ids` (seeds first, then in the order given) and the links between them.

    `pairs` are links the tool itself walked; each is written the way the graph records it, whichever way it was walked.
    With `induced` every other recorded link between two answer nodes is added too, so the picture is complete.
    Past max_nodes / max_edges the rest is left out and `truncated` is set."""
    seeds = [s for s in dict.fromkeys(seeds) if s in G]
    order = list(dict.fromkeys([*seeds, *(i for i in ids if i in G)]))
    truncated = len(order) > max_nodes
    order = order[:max_nodes]
    keep, seed_set = set(order), set(seeds)
    nodes = []
    for nid in order:
        n = node_data(G, nid)
        if nid in seed_set:
            n["role"] = "seed"
        nodes.append(n)

    seen, edges = set(), []

    def add(u, v):
        nonlocal truncated
        if (u, v) in seen or u not in keep or v not in keep or not G.has_edge(u, v):
            return
        if len(edges) >= max_edges:
            truncated = True
            return
        seen.add((u, v))
        edges.append(edge_data(G, u, v))

    for u, v in pairs or ():
        add(u, v) if G.has_edge(u, v) else add(v, u)
    if induced:
        for u in order:
            for v in G.successors(u):
                add(u, v)
    return {"nodes": nodes, "edges": edges, "truncated": truncated}


# ------------------------------------------------------------------ one function per tool, the same walk as its text


def neighbours(G, nid: str, relation: str | None = None) -> dict[str, Any]:
    """A node and everything directly linked to it (optionally one relation only). Only those direct links are drawn."""
    pairs = [(u, nid) for u, _, d in G.in_edges(nid, data=True) if not relation or d.get("relation") == relation]
    pairs += [(nid, v) for _, v, d in G.out_edges(nid, data=True) if not relation or d.get("relation") == relation]
    return subgraph(G, [x for p in pairs for x in p], pairs=pairs, seeds=[nid], induced=False)


def affected(G, seed: str, relations: Iterable[str], depth: int) -> dict[str, Any]:
    """graphify's own impact walk (affected_nodes): what depends on the seed. Each hit keeps its depth and the link it
    was reached by; the hit's own link to whatever it depends on is drawn."""
    from graphify.affected import affected_nodes

    hits = affected_nodes(G, seed, relations=tuple(relations), depth=depth)
    members = [v for _, v, d in G.out_edges(seed, data=True) if str(d.get("relation", "")) in ("method", "contains")]
    reached = {seed, *members, *(h.node_id for h in hits)}
    rel = set(relations)
    pairs = [(h.node_id, t) for h in hits for _, t, d in G.out_edges(h.node_id, data=True)
             if t in reached and str(d.get("relation", "")) in rel]
    pairs += [(seed, m) for m in members if any(p[1] == m for p in pairs)]
    used = {x for p in pairs for x in p}
    out = subgraph(G, [*(m for m in members if m in used), *(h.node_id for h in hits)], pairs=pairs, seeds=[seed],
                   induced=False)
    depth_of = {h.node_id: h.depth for h in hits}
    for n in out["nodes"]:
        if n["id"] in depth_of:
            n["depth"] = depth_of[n["id"]]
    return out


def query(G, question: str, mode: str, depth: int, context_filters: list[str] | None) -> dict[str, Any]:
    """graphify's own query walk (as _query_graph_text runs it): the best-matching seeds, then bfs or dfs outward."""
    from graphify import serve as gs

    terms = gs._query_terms(question)
    qs = gs._score_query(G, terms, collect_per_term_seeds=True)
    best = qs.best_seed_by_term
    intent = {t for t in best if t in gs._RELATIONAL_INTENT_TERMS}
    if intent and any(t not in gs._RELATIONAL_INTENT_TERMS for t in terms):
        best = {t: n for t, n in best.items() if t not in intent}
    seeds = gs._pick_seeds(qs.ranked, G=G, best_seed_by_term=best)
    if not seeds:
        return {"nodes": [], "edges": [], "truncated": False}
    filters, _ = gs._resolve_context_filters(question, context_filters)
    T = gs._filter_graph_by_context(G, filters)
    nodes, edges = gs._dfs(T, seeds, depth) if mode == "dfs" else gs._bfs(T, seeds, depth)
    rest = sorted(set(nodes) - set(seeds), key=lambda n: (-G.degree(n), n))   # busiest first, as the text lists them
    return subgraph(G, rest, pairs=[(e[0], e[1]) for e in edges], seeds=seeds, induced=False)


def path(G, a: str, z: str, max_hops: int, undirected: bool) -> dict[str, Any] | None:
    """One shortest chain from a to z within max_hops, or None. Links are drawn the way the graph records them."""
    import networkx as nx

    H = G.to_undirected(as_view=True) if undirected else G
    try:
        ids = nx.shortest_path(H, a, z)
    except (nx.NetworkXNoPath, nx.NodeNotFound):
        return None
    if len(ids) - 1 > max_hops:
        return None
    out = subgraph(G, ids, pairs=list(zip(ids, ids[1:])), seeds=[a, z], induced=False)
    out["hops"] = len(ids) - 1
    return out


def community(G, cid: str) -> dict[str, Any]:
    """Every node of one community and the links inside it."""
    ids = sorted((n for n, d in G.nodes(data=True) if str(d.get("community")) == str(cid)),
                 key=lambda n: (-G.degree(n), n))
    return subgraph(G, ids)
