"""The showcase container's one HTTP port: the MCP server for agents, and the page's typed questions.

    /healthz   200 at once, with whether Neo4j is ready yet (the port opens before Neo4j has started)
    /api/ask   {"repo", "question"} -> call_sequence as JSON; {"scope": "all", "question"} -> semantic_search over
               every repo as JSON. The same tool functions the MCP server runs, called in-process.
    anything else: the MCP server (streamable HTTP at /mcp). On Cloudflare the Worker checks each agent's website-issued
               token and forwards the call with the Worker's own key (WORKER_KEY) and the account as the caller
               (x-taffee-caller: acct-<n>); tokens in MCP_TOKENS are also accepted, as on any MCP server.

Requests other than /healthz wait until Neo4j answers, so a request that woke the container gets its answer rather
than an error. Run on $PORT (default 8080).
"""
import asyncio
import hmac
import json
import os
import re
import time

import anyio
import uvicorn

import server  # the MCP server module: its tools, store, tokens and BearerAuth

REPO = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
READY_TIMEOUT = float(os.environ.get("READY_TIMEOUT_SECONDS", "240"))
_ready = asyncio.Event()
CALLER = re.compile(rb"^acct-[0-9]{1,12}$")
WORKER_KEY = os.environ.get("WORKER_KEY", "").encode()


class WorkerAuth(server.BearerAuth):
    """BearerAuth that also trusts the Worker. The container has no public address: only the Worker reaches it, and it
    sends its own key with the account it has already checked with the website. Sessions and the per-caller rate limit
    then follow the account, so a client that swaps in a fresh short-lived token keeps its session."""

    def caller_name(self, headers):
        got = headers.get(b"authorization", b"")
        supplied = got[7:] if got[:7].lower() == b"bearer " else b""
        if len(WORKER_KEY) >= 32 and hmac.compare_digest(supplied, WORKER_KEY):
            caller = headers.get(b"x-taffee-caller", b"")
            return caller.decode() if CALLER.match(caller) else None
        return super().caller_name(headers)


mcp_app = WorkerAuth(server.mcp.streamable_http_app())


def _neo4j_answers() -> bool:
    """True once Neo4j answers a read on the showcase database."""
    try:
        with server.driver.session(default_access_mode="READ") as s:
            s.run("MATCH (s:ContextSnapshot) RETURN count(s) AS n").single()
        return True
    except Exception:
        return False


async def _wait_for_neo4j() -> None:
    started = time.monotonic()
    while not await anyio.to_thread.run_sync(_neo4j_answers):
        await asyncio.sleep(0.25)
    print(f"STARTUP neo4j ready {time.monotonic() - started:.1f} s after the front started", flush=True)
    _ready.set()


async def _reply(send, status: int, body: dict) -> None:
    data = json.dumps(body).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"cache-control", b"no-store")]})
    await send({"type": "http.response.body", "body": data})


async def _read_body(receive, limit: int = 4096) -> bytes:
    body = b""
    while True:
        msg = await receive()
        body += msg.get("body", b"")
        if len(body) > limit:
            raise ValueError("request too large")
        if not msg.get("more_body"):
            return body


def _run_tool(every: bool, repo: str, question: str) -> str:
    """Call the tool the way the MCP server would, logged and rate limited under the caller name 'page'."""
    server._caller.set("page")
    if every:
        return server.semantic_search(query=question, repo="", top_k=25, format="json")
    return server.call_sequence(repo=repo, question=question, format="json", max_steps=30)


async def _ask(scope, receive, send) -> None:
    if scope["method"] != "POST":
        return await _reply(send, 405, {"error": "POST a question"})
    try:
        body = json.loads(await _read_body(receive) or b"{}")
    except ValueError:
        return await _reply(send, 400, {"error": "send JSON"})
    every = body.get("scope") == "all"
    repo, question = str(body.get("repo") or ""), str(body.get("question") or "").strip()
    if not (every or REPO.match(repo)) or not (3 <= len(question) <= 300):
        return await _reply(send, 400, {"error": "a repository and a question of 3 to 300 characters are needed"})
    t = time.monotonic()
    try:
        out = await anyio.to_thread.run_sync(_run_tool, every, repo, question)
    except ValueError as e:
        limited = "rate limit" in str(e).lower()
        return await _reply(send, 429 if limited else 422,
                            {"error": "Too many questions this minute; try again shortly." if limited else str(e)[:300]})
    if not out.lstrip().startswith("{"):
        return await _reply(send, 422, {"error": out[:300]})
    await _reply(send, 200, {"search" if every else "result": json.loads(out), "ms": round((time.monotonic() - t) * 1000)})


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        async def on_receive():
            msg = await receive()
            if msg["type"] == "lifespan.startup":
                asyncio.get_running_loop().create_task(_wait_for_neo4j())
            return msg
        return await mcp_app(scope, on_receive, send)  # the MCP app's own lifespan runs its session manager
    if scope["type"] != "http":
        return await mcp_app(scope, receive, send)
    if scope["path"] == "/healthz":
        return await _reply(send, 200, {"ready": _ready.is_set()})
    try:
        await asyncio.wait_for(_ready.wait(), READY_TIMEOUT)
    except asyncio.TimeoutError:
        return await _reply(send, 503, {"error": "Context did not start in time; try again."})
    if scope["path"] == "/api/ask":
        return await _ask(scope, receive, send)
    return await mcp_app(scope, receive, send)


if __name__ == "__main__":
    print(f"tokens loaded for: {', '.join(sorted(server.TOKENS)) or '(none: /mcp refuses every request)'}", flush=True)
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8080")), lifespan="on", log_level="warning")
