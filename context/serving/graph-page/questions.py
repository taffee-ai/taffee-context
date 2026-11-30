"""Run each repo's example questions through the real MCP tools and save the answers for the page.

  python questions.py <spec.json> <export-dir> <out-data-dir>

Env: MCP_URL, MCP_TOKEN. Paces calls to stay under the server's per-token limit (PACE_SECONDS, default 6.5).
Writes <out>/<repo>/questions.json: about, and per question the text, what it shows, the tool and arguments,
the answer text, and the answer as data: for graph tools the same call again with format="json" (its nodes and
links, which the page draws), else the node ids the answer text mentions (semantic search).
"""
import asyncio, json, os, re, sys, time
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

PACE = float(os.environ.get("PACE_SECONDS", "6.5"))
# tools that can answer with format="json": {nodes, edges} with the graph's own ids
GRAPH_TOOLS = {"get_node", "explain", "get_neighbors", "affected", "god_nodes", "get_community", "shortest_path", "query_graph"}


def compact(doc: dict) -> dict:
    """The JSON answer cut to what the page needs: node ids, the seeds, and links as [from, to, relation]."""
    return {"nodes": [n["id"] for n in doc["nodes"]], "seeds": [n["id"] for n in doc["nodes"] if n.get("role") == "seed"],
            "edges": [[e["from"], e["to"], e["relation"]] for e in doc["edges"]], "truncated": doc["truncated"]}


def mentioned(answer: str, graph: dict, args: dict) -> list[str]:
    """Node ids an answer refers to: ids passed in, plus, on each answer line that names a file, the nodes from
    that file whose label appears on the line. Search hits list their symbols on the line after the file."""
    by_id, by_file = {n["id"]: n for n in graph["nodes"]}, {}
    for n in graph["nodes"]:
        by_file.setdefault(n["file"], []).append(n)
    ids = [v for v in args.values() if isinstance(v, str) and v in by_id]
    lines = answer.splitlines()
    for i, line in enumerate(lines):
        for f in re.findall(r"([\w./@-]+\.\w+)(?::L?\d+|\s+L\d+)", line):
            text = line + ("\n" + lines[i + 1] if i + 1 < len(lines) and "symbols:" in lines[i + 1] else "")
            for n in by_file.get(f, []):
                lab = n["label"]
                if lab and re.search(r"(?<![\w.])" + re.escape(lab) + r"(?![\w(])", text.replace("()", "")) or (lab.endswith("()") and lab in text):
                    ids.append(n["id"])
    seen, out = set(), []
    for i in ids:
        if i not in seen:
            seen.add(i); out.append(i)
    return out[:60]


async def main(spec_path: str, export_dir: str, out_dir: str) -> None:
    spec = json.load(open(spec_path))
    headers = {"Authorization": "Bearer " + os.environ["MCP_TOKEN"]}
    async with streamablehttp_client(os.environ["MCP_URL"], headers=headers) as (r, w, _):
        async with ClientSession(r, w) as s:
            await s.initialize()
            for repo, entry in spec.items():
                graph = json.load(open(os.path.join(export_dir, repo, "graph.json")))
                done = []
                for q in entry["questions"]:
                    args = {"repo": repo, **q["args"]}
                    started = time.monotonic()
                    res = await s.call_tool(q["tool"], args)
                    answer = "\n".join(c.text for c in res.content if getattr(c, "text", None)).strip()
                    ok = not res.isError and "No node matching" not in answer and "not found" not in answer.lower()[:200]
                    ids = mentioned(answer, graph, q["args"])
                    print(f"{'ok ' if ok else 'BAD'} {repo:20} {q['tool']:16} {len(ids):3} nodes  {q['q']}", flush=True)
                    if not ok:
                        print("    " + answer[:300].replace("\n", "\n    "), flush=True)
                    await asyncio.sleep(max(0.0, PACE - (time.monotonic() - started)))
                    data, nodes_from = None, "text"
                    if q["tool"] == "semantic_search":
                        started = time.monotonic()
                        jres = await s.call_tool(q["tool"], {**args, "format": "json"})
                        jtext = "\n".join(c.text for c in jres.content if getattr(c, "text", None)).strip()
                        if not jres.isError and jtext.startswith("{"):
                            ids, nodes_from = list(dict.fromkeys(x["id"] for m in json.loads(jtext)["matches"] for x in m["symbols"])), "json"
                        await asyncio.sleep(max(0.0, PACE - (time.monotonic() - started)))
                    if q["tool"] in GRAPH_TOOLS:
                        started = time.monotonic()
                        jres = await s.call_tool(q["tool"], {**args, "format": "json"})
                        jtext = "\n".join(c.text for c in jres.content if getattr(c, "text", None)).strip()
                        if not jres.isError and jtext.startswith("{"):
                            data = compact(json.loads(jtext))
                        print(f"    graph: {len(data['nodes']) if data else 0} nodes, {len(data['edges']) if data else 0} links"
                              f"{'' if data else '  (' + jtext[:120] + ')'}", flush=True)
                        await asyncio.sleep(max(0.0, PACE - (time.monotonic() - started)))
                    # the call sequence the answer is about: the symbol the tool looked up, else the search question
                    seq_args = {"repo": repo, "format": "json"}
                    sym = q["args"].get("label") or (q["args"].get("query") if q["tool"] == "affected" else None)
                    if q.get("sequence") is False:  # no meaningful sequence; the spec says why
                        seq_args = None
                    elif sym:
                        seq_args["symbol"] = sym
                    else:
                        seq_args["question"] = q["args"].get("query") or q["q"]
                    sequence, why = None, (q.get("why") if q.get("sequence") is False else None)
                    if seq_args:
                        started = time.monotonic()
                        sres = await s.call_tool("call_sequence", seq_args)
                        stext = "\n".join(c.text for c in sres.content if getattr(c, "text", None)).strip()
                        if sres.isError or not stext.startswith("{"):
                            why = stext[:200]
                        else:
                            sequence = json.loads(stext)
                        print(f"    sequence: {len(sequence['sequence']['steps']) if sequence else 0} calls"
                              f"{'' if sequence else '  (' + (why or 'skipped') + ')'}", flush=True)
                        await asyncio.sleep(max(0.0, PACE - (time.monotonic() - started)))
                    done.append({"q": q["q"], "shows": q["shows"], "tool": q["tool"], "args": q["args"],
                                 "answer": answer, "nodes": data["nodes"] if data else ids, "graph": data, "nodesFrom": "json" if data else nodes_from, "ok": ok, "sequence": sequence, "noSequence": why})
                os.makedirs(os.path.join(out_dir, repo), exist_ok=True)
                with open(os.path.join(out_dir, repo, "questions.json"), "w") as f:
                    json.dump({"repo": repo, "commit": graph["commit"], "about": entry["about"], "questions": done}, f, indent=1)

if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:4]))
