"""Local preview only: lets the page send a typed question to the MCP tool call_sequence.

The token stays here, never in the page. POST /ask {"repo": "...", "question": "..."} -> {"result": <call_sequence json>, "ms": n}.
POST /ask {"scope": "all", "question": "..."} -> {"search": <semantic_search json over every repo>, "ms": n}.
The MCP server's own per-token limit (10 a minute) applies to everyone using this preview together.
"""
import json, os, re, time

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

MCP_URL = os.environ["MCP_URL"]
TOKEN = open(os.environ["TOKEN_FILE"]).read().split()[1]
REPO = re.compile(r"^[A-Za-z0-9._-]{1,100}$")


async def ask(request):
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "send JSON"}, status_code=400)
    repo, question = str(body.get("repo") or ""), str(body.get("question") or "").strip()
    every = body.get("scope") == "all"
    if not (every or REPO.match(repo)) or not (3 <= len(question) <= 300):
        return JSONResponse({"error": "a repository and a question of 3 to 300 characters are needed"}, status_code=400)
    t = time.monotonic()
    try:
        async with streamablehttp_client(MCP_URL, headers={"Authorization": "Bearer " + TOKEN}) as (r, w, _):
            async with ClientSession(r, w) as s:
                await s.initialize()
                if every:  # repo left empty: semantic_search looks through every repo
                    res = await s.call_tool("semantic_search", {"query": question, "repo": "", "top_k": 25, "format": "json"})
                else:
                    res = await s.call_tool("call_sequence", {"repo": repo, "question": question, "format": "json", "max_steps": 30})
    except Exception:
        return JSONResponse({"error": "the Context service did not answer"}, status_code=502)
    out = "\n".join(c.text for c in res.content if getattr(c, "text", None)).strip()
    if res.isError or not out.startswith("{"):
        limited = "rate limit" in out.lower()
        return JSONResponse({"error": "Too many questions this minute; try again shortly." if limited else out[:300]},
                            status_code=429 if limited else 422)
    return JSONResponse({"search" if every else "result": json.loads(out), "ms": round((time.monotonic() - t) * 1000)})


app = Starlette(routes=[Route("/ask", ask, methods=["POST"])])
