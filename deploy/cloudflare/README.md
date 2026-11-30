# Context showcase on Cloudflare

The code graph page and a live Context, run on Cloudflare: a Worker serves the page and its graph data as static files, and one container answers typed questions and agents' MCP calls. The container holds Neo4j with the published snapshots, the MCP server and the embedding model. The database is inside the container image; it is never in git.

```
visitor ── https://taffeeai.com/context-graph ──► Worker static assets (page, graph data)   no container, no login
        └─ POST /api/ask (logged in) ──────────► Worker ─► Durable Object ─► container :8080   wakes it
agent ──── /mcp  (Bearer token) ───────────► Worker checks the token ─► same container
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

The Worker reads the website's own session cookie (`__Host-taffee_session`, sealed by taffee-brand's `website/lib/auth.js`), so it needs the website's `SESSION_SECRET` as its own secret and must answer on taffeeai.com itself: a `__Host-` cookie is never sent to another host. The routes in `wrangler.jsonc` take only `/context-graph*`, `/assets/context-graph.*`, `/data/context/*` and `/api/ask`; everything else on taffeeai.com stays the website's. The page's shared assets (`/assets/site.css`, favicons) then come from the website. On the workers.dev address the page works but typed questions answer "log in" with a link to taffeeai.com.

The cookie is trusted until it expires (7 days); the Worker does not look up the account in the website's database.

## Cost guards

The Workers Paid plan ($5 a month) includes 25 GiB-hours of container memory a month. Everything else here is set to keep usage near that.

- Page and graph data are static files: viewing graphs never wakes the container.
- One container instance (one named Durable Object), 1 vCPU and 3 GiB. CPU is billed only while busy.
- It sleeps after 5 minutes without a request (`SLEEP_AFTER_MS`).
- Typed questions: logged-in accounts only, one a minute each (`ASK_LIMIT`). Unauthenticated asks are refused in the Worker and never wake the container.
- `/mcp` is refused in the Worker unless the bearer token is valid, so unauthenticated calls never wake it.
- At most `DAILY_AWAKE_MINUTES` (240) awake a day; after that typed questions are refused until the next UTC day.

At the cap (120 awake hours a month), the most a month can cost is about $16 including the plan, if the CPU were busy the whole time; with the CPU mostly waiting between questions it is about $8. A quiet month stays at $5.

## Build and deploy

On the build machine (Docker only), from a checkout of this repository:

1. Make a dump of the showcase database, with its Neo4j stopped:
   `docker run --rm -v <neo4j-data-volume>:/data -v <dir>:/dump neo4j:5.26.0-community neo4j-admin database dump neo4j --to-path=/dump`
2. Extract taffee-brand's `website/` at a committed version: `git -C taffee-brand archive HEAD website | tar -x -C <site>`
3. Build and check: `FORBID=<forbidden-terms-file> sh deploy/cloudflare/build.sh <dump> <site>/website`
4. Deploy: the same command with `deploy` at the end. It needs `CF_ENV`, a private file holding `CLOUDFLARE_API_TOKEN` (an account API token with Workers Scripts, Workers Containers, Cloudchamber and Workers Routes edit) and `CLOUDFLARE_ACCOUNT_ID`.
5. Secrets, once: `wrangler secret put MCP_TOKENS` with `name:token[,name:token]` on stdin (the container reads them when it next starts), and `wrangler secret put SESSION_SECRET` with the website's value. The token also needs Workers Routes edit on the taffeeai.com zone for the routes.

The first deploy uploads the image (about 4 GB). Later deploys upload only changed layers.
