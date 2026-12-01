# Context showcase on Cloudflare

The code graph page and a live Context, run on Cloudflare: a Worker serves the page and its graph data as static files, and one container answers typed questions and agents' MCP calls. The container holds Neo4j with the published snapshots, the MCP server and the embedding model. The database is inside the container image; it is never in git.

```
visitor ── https://taffeeai.com/context-graph ──► Worker static assets (page, graph data)   no container, no login
        └─ POST /api/ask (logged in) ──────────► Worker ─► Durable Object ─► container :8080   wakes it
agent ──── /mcp/context (Bearer tfe_…) ───► Worker asks taffeeai.com about the token's hash ─► same container
```

## Files

| Path | What it is |
|---|---|
| `container/Dockerfile` | The image: Neo4j with the snapshots loaded at build time, the MCP server, the model, `front.py` |
| `container/front.py` | The container's one port: `/healthz`, `/api/ask` (typed questions, all-repo search) and `/mcp` |
| `container/start.sh`, `container/neo4j.conf` | Starts Neo4j (localhost only, small memory) and the front |
| `container/gen_data.sh` | Run in the built image: exports the graphs, lays them out and runs the example questions, so the page shows what the container serves |
| `prod_page.py` | Builds the public page from `context/serving/graph-page/` and the website's committed header and footer |
| `worker/` | The Worker (`src/index.ts`), its `wrangler.jsonc`, and the one-line `Dockerfile` wrangler pushes |
| `build.sh` | Does all of the above on the build machine, in Docker, and deploys with `deploy` |
| `wrangler.Dockerfile` | A throwaway toolbox: Node, wrangler and the Docker CLI |

`.stage/` and `worker/public/` are generated and ignored.

## Login

Saved questions, graphs and sequences are open to everyone. Typed questions and the all-repos search need a taffeeai.com login, at most one a minute per account.

The Worker never holds the website's session secret. For each typed question it forwards only the visitor's `__Host-taffee_session` cookie to the website's `GET https://taffeeai.com/api/account` and reads the JSON:
- `signedIn: true` with an account: it answers.
- `signedIn: false`: 401, and the page shows Log in.
- Anything else: 503, try again.

The website checks its own database, so disabled accounts are refused at once. Nothing from that response is passed back, including its `Set-Cookie`. The one-a-minute limit is keyed by a SHA-256 of the lowercased email, and neither the email nor the cookie is logged. This was agreed with taffee-brand on 2026-11-30.

A `__Host-` cookie is only sent to taffeeai.com itself, so the Worker must answer there. The routes in `wrangler.jsonc` take only `/context-graph*`, `/assets/context-graph.*`, `/data/context/*` and `/api/ask`, all agreed with taffee-brand; everything else on taffeeai.com stays the website's. The page's shared assets (`/assets/site.css`, favicons) come from the website. On the workers.dev address the page works, but typed questions answer "log in" with a link to taffeeai.com.

## MCP for agents

Agents connect to `https://taffeeai.com/mcp/context` with a bearer token they create at taffeeai.com/account. Tokens last 10 minutes at most and must include Context.

For each call, the Worker:
1. Refuses anything not shaped like `tfe_` plus 43 characters, without calling anything.
2. Sends the token's SHA-256 (never the token) to the website's `POST /api/tokens/check`, with its own check key, and caches the answer for the `cacheSeconds` the website gives (at most 60).
3. Answers `valid: false` with 401, and website or check-key trouble with 503.
4. Calls the container at `/mcp` with the Worker's own key (`WORKER_KEY`) and `x-taffee-caller: acct-<account>`.

The container trusts that pair (`WorkerAuth` in `container/front.py`); it has no public address, so only the Worker can send it. MCP sessions and the container's per-caller limit follow the account, so a client that swaps in a fresh token keeps its session. Neither the token nor its hash is logged. Agreed with taffee-brand on 2026-11-30.

## Cost guards

The Workers Paid plan ($5 a month) includes 25 GiB-hours of container memory a month. Everything else here is set to keep usage near that.

- Page and graph data are static files: viewing graphs never wakes the container.
- One container instance (one named Durable Object), 1 vCPU and 3 GiB. CPU is billed only while busy.
- It sleeps after 5 minutes without a request (`SLEEP_AFTER_MS`).
- Typed questions: logged-in accounts only, one a minute each (`ASK_LIMIT`). Unauthenticated asks are refused in the Worker and never wake the container.
- MCP calls are refused in the Worker unless the website says the token is valid, so they never wake the container otherwise. 60 MCP requests a minute per account (`MCP_LIMIT`), however many tokens it holds; the container also allows 30 tool calls a minute per account. Both answer with the website's "limit on the hosted preview" wording.
- At most `DAILY_AWAKE_MINUTES` (240) awake a day; after that typed questions are refused until the next UTC day.

At the cap (120 awake hours a month), the most a month can cost is about $16 including the plan, if the CPU were busy the whole time; with the CPU mostly waiting between questions it is about $8. A quiet month stays at $5.

## Build and deploy

On the build machine (Docker only), from a checkout of this repository:

1. Make a dump of the showcase database, with its Neo4j stopped:
   `docker run --rm -v <neo4j-data-volume>:/data -v <dir>:/dump neo4j:5.26.0-community neo4j-admin database dump neo4j --to-path=/dump`
2. Extract taffee-brand's `website/` at a committed version: `git -C taffee-brand archive HEAD website | tar -x -C <site>`
3. Build and check: `FORBID=<forbidden-terms-file> sh deploy/cloudflare/build.sh <dump> <site>/website`
4. Deploy: the same command with `deploy` at the end. It needs `CF_ENV`, a private file holding `CLOUDFLARE_API_TOKEN` (an account API token with Workers Scripts, Workers Containers, Cloudchamber and Workers Routes edit) and `CLOUDFLARE_ACCOUNT_ID`.
5. Secrets, once, with `wrangler secret put <name>` (value on stdin):
   - `WORKER_KEY`: random, at least 32 characters. The container gets it when it next starts.
   - `MCP_CHECK_KEY_CONTEXT`: the same value as on the website's Pages project.

   The deploy token also needs Workers Routes edit on the taffeeai.com zone, for the routes.

The first deploy uploads the image (about 4 GB). Later deploys upload only changed layers.
