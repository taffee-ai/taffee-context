# Operator guide

Run these commands on the designated execution host described by the local build and test policy. Node 20+, Python 3.10+ and Docker Compose are required. Use a dedicated Python environment for the pinned Graphify package.

```sh
npm install
python3 -m venv .venv
.venv/bin/pip install -r context/ingestion/extract/code/requirements.txt
export GRAPHIFY_PYTHON="$PWD/.venv/bin/python"
export GRAPHIFY_BIN="$PWD/.venv/bin/graphify"
export NEO4J_PASSWORD='<choose-a-password>'
export NEO4J_URI='bolt://127.0.0.1:17687'
# The stack definition lives in the taffee-core umbrella repository (infra/compose.yaml), beside this one
docker compose -f ../taffee-core/infra/compose.yaml up -d graphdb
npm run context -- init-schema
```

For a local Git repository, obtain the exact full SHA with `git -C <repo> rev-parse HEAD`. Use an output path outside the repository or a path ending in `.snapshot.json`, which Git ignores at `context/` level. A snapshot file contains source code metadata and should be handled as sensitive data.

```sh
npm run context -- ingest my-repo /path/to/repo <full-sha> context/my-repo.snapshot.json
npm run context -- verify my-repo <full-sha> context/my-repo.snapshot.json
npm run context -- query my-repo resolve
npm run context -- query my-repo find_symbol caller <full-sha> 10
npm run context -- query my-repo get_callees <localId> <full-sha>
```

`extract` writes a snapshot file without accessing Neo4j; `load` imports an existing snapshot. `ingest` extracts, saves, and loads. Pass `-` as the output path to avoid saving a snapshot file. `verify` compares the saved snapshot's content hash, raw artifact hash, and entity/relationship counts with Neo4j. `query` uses a repository ID and optional exact commit; omitted commit means latest ingested commit time. Query outputs are structural evidence, not permission-filtered context packs. Restrict database and CLI access to trusted operators.

For automated checks, run `npm run typecheck` and `npm test`. Set `TAFFEE_NEO4J_TEST=1` to enable live database and Graphify tests. `TAFFEE_CONTEXT_REPOS` is an optional JSON allowlist for the separate `graphQueryTool` wrapper; the operator CLI is controlled by host/database access.

## Semantic layer (chunks, embeddings, search)

Requires a ready structural snapshot (`ingest` or `load`) and the embedding runtime. The embedding model runs locally in the same container as the CLI: build the image with `docker build -f Dockerfile.base -t taffee-base:dev .` (Node 20, Python 3.12, Graphify 0.9.51, torch CPU 2.8.0, transformers 4.57.1, and the pinned model and remote code baked in). Runs are offline (`HF_HUB_OFFLINE=1`); no hosted API or key is used.

```sh
npm run context -- chunk-embed my-repo /path/to/repo <full-sha>
npm run context -- search my-repo "where are failed payments retried" - 5
```

`chunk-embed` is idempotent: a complete layer reports `unchanged` without loading the model, and an interrupted run resumes by embedding only chunks that have no vector. It refuses a different configuration for a complete snapshot, and a second builder while one holds the snapshot's lease. `EMBED_TIMEOUT_MS` overrides the 2-hour embedder timeout; `TORCH_THREADS` (default 2) sets CPU threads. Load only one model-loading process at a time on a small host: the model needs about 1.2 GB resident and runs at 2.0 to 2.6 seconds per chunk on 2 threads for NestJS and FastAPI.

`search <repoId> <query> [sha|-] [topK]` embeds the query with the same model and returns file, line range, score, a truncation flag and up to 10 contained entities, plus `fetched`, `matched`, `filteredOut` and `possiblyIncomplete`. Omitting the commit means the latest commit whose semantic layer is ready. Results are structural and semantic evidence, not permission-filtered context.

Memory and the token cap: run the model container with `--memory` equal to `--memory-swap` so an overrun kills the container instead of swapping the host. The model needs about 1.0 GB resident for typical chunks, but attention memory grows with the square of a chunk's token count. `EMBED_MAX_TOKENS` (128 to 8192, default 8192) caps tokens per chunk; at 2048 the embedder peak was 1,849 MB on FastAPI. The cap is stored in the snapshot's semantic config and each cut chunk is flagged `tokenTruncated` (also shown in search results), and `search` reports `method` (`index` or `exact-scan`). An incomplete semantic layer restarts if you change the config; a complete layer refuses it. `EMBED_SEGMENT` (default 100) sets how many chunks one embedder process handles.

## Submodules (manual approval, depth 1)

A repository whose commit pins submodules is ingested normally. Each submodule is recorded on the snapshot (`submodulesJson`: path, pinned commit, URL from that commit's `.gitmodules`; `submoduleCount`), and its folder is empty in the checkout, so none of its code enters the parent's graph or chunks. Nothing is fetched for it.

A submodule is ingested only when an operator approves it, as its own repository at its pinned commit, through the same allowlist and bounds as any other source. Only submodules of the repository you asked for are considered: a submodule's own submodules are listed, never followed.

Before approving, size it up:

```
npx tsx context/cli.ts submodules <repoPath|https-url> <full-sha> [--inspect]
```

Without `--inspect` it lists the pinned submodules and reads nothing from the network beyond the parent itself. With `--inspect` it fetches each submodule's pinned commit (https to a public host name only; no credentials, redirects, hooks or checkout; every blob over 1 MiB skipped; deleted afterwards) and reports, per submodule: file count and bytes, code files and bytes (the extensions chunking reads), files over 1 MiB, symlinks and their paths, nested submodules, top extensions, largest files, and whether a separate ingestion would pass the current bounds (5,000 code files, 1 MiB per code file, no symlinks).

To approve one, add its URL prefix to `INGEST_SOURCE_ALLOWLIST` and submit it with `--ref <pinned sha>`. Ingestion does not resolve submodules automatically.

## Static graph export (for a website)

`python -m taffee_context.export` writes one ready snapshot per repo as static files a website can draw without querying anything: `<out>/<repo>/graph.json`, `meta.json` and `sequences.json`. Run it in the MCP image (it needs the Neo4j driver and Graphify) with `NEO4J_URI`, `NEO4J_USER` and `NEO4J_PASSWORD`. It reads through the read-only view and never writes to the database.

```sh
python -m taffee_context.export --out /export --repo my-repo [--repo other-repo] [--forbid-file /secrets/forbid.txt]
python -m taffee_context.export --out /export --all
python -m taffee_context.export --out /export --repo my-repo --commit <sha-or-prefix>
```

- **Same graph as the MCP tools.** The graph is rebuilt by the same function the MCP server uses, from the same snapshot (the newest ready one unless `--commit` is given).
- **`graph.json`** holds nodes (id, label, kind, file within the repo, line, community, degree), edges (source, target, relation, confidence), communities named after their most-connected member by Graphify (no LLM) with size and cohesion, Graphify's god nodes and its surprising connections. Output is sorted, so the same snapshot gives the same bytes.
- **`meta.json`** holds the repo, commit, commit date, node, edge, community and chunk counts, the submodules the commit pins, the number of call sequences, the Graphify version, the export time, and the SHA-256 and size of `graph.json`.
- **`sequences.json`** holds a call sequence for every function outside tests that calls something: its calls in source order, two levels deep, at most 25, as `[from, to, line, depth, flag]` (flag 1 = called again, not expanded; 2 = recursion), plus the participant (class or file) of each function. It is made by the same code as the MCP tool `call_sequence`, so a page shows what an agent would get. Static: the order comes from the source, not from a recorded run.
- **Nothing from the build machine.** Before writing, every string is checked for absolute paths (`/Users/`, `/home/`, `/tmp/`, `/state/`, `C:\` and similar), private IP addresses, and the terms in `--forbid-file` (one per line, for machine and user names; keep that file out of git). Any match means nothing is written for that repo and the command exits with status 1. A node whose file is outside the repository is refused the same way.
- Graphify's own HTML viewer is not used: the website draws `graph.json` in its own style.
