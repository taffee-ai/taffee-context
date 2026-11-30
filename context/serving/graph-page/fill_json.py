"""Add the MCP tools' JSON answers to saved questions that lack them, without asking anything else again.

  python fill_json.py <data-dir>        (the folder holding <repo>/questions.json)

Env: MCP_URL, MCP_TOKEN, PACE_SECONDS (default 6.5). Graph tools: saves q.graph (nodes, seeds, links) and q.nodes.
semantic_search: saves q.nodes as the ids of the symbols inside its matches, and marks q.nodesFrom = "json".
Everything else in the file is left as it is.
"""
import asyncio, json, os, sys, time
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from questions import GRAPH_TOOLS, compact  # noqa: E402  (same shape as a full run)

PACE = float(os.environ.get("PACE_SECONDS", "6.5"))


async def main(data_dir: str) -> None:
    headers = {"Authorization": "Bearer " + os.environ["MCP_TOKEN"]}
    async with streamablehttp_client(os.environ["MCP_URL"], headers=headers) as (r, w, _):
        async with ClientSession(r, w) as s:
            await s.initialize()
            for repo in sorted(os.listdir(data_dir)):
                path = os.path.join(data_dir, repo, "questions.json")
                if not os.path.isfile(path):
                    continue
                doc = json.load(open(path))
                changed = False
                for q in doc["questions"]:
                    search = q["tool"] == "semantic_search"
                    if not (q["tool"] in GRAPH_TOOLS and not q.get("graph")) and not (search and q.get("nodesFrom") != "json"):
                        continue
                    started = time.monotonic()
                    res = await s.call_tool(q["tool"], {"repo": repo, **q["args"], "format": "json"})
                    body = "\n".join(c.text for c in res.content if getattr(c, "text", None)).strip()
                    if res.isError or not body.startswith("{"):
                        print(f"BAD {repo:20} {q['tool']:16} {body[:150]}", flush=True)
                    elif search:
                        ids = list(dict.fromkeys(x["id"] for m in json.loads(body)["matches"] for x in m["symbols"]))
                        q["nodes"], q["nodesFrom"], changed = ids, "json", True
                        print(f"ok  {repo:20} {q['tool']:16} {len(ids):3} symbols  {q['q']}", flush=True)
                    else:
                        g = compact(json.loads(body))
                        q["graph"], q["nodes"], changed = g, g["nodes"], True
                        print(f"ok  {repo:20} {q['tool']:16} {len(g['nodes']):3} nodes {len(g['edges']):3} links  {q['q']}", flush=True)
                    await asyncio.sleep(max(0.0, PACE - (time.monotonic() - started)))
                if changed:
                    with open(path, "w") as f:
                        json.dump(doc, f, indent=1)

asyncio.run(main(sys.argv[1]))
