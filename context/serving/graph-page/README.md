# Code graph page

A web page that shows each exported repository as a graph, with call sequences, saved example questions and typed questions answered by the MCP tools. It is plain HTML, CSS and JavaScript with no libraries. The graph is drawn on a canvas and the sequence diagrams in SVG.

The page is built from static files. Only typed questions need a running service: the small ask proxy here, which holds the MCP token so the page never does.

## Files

| File | What it is |
|---|---|
| `main.html` | The page body. `assemble.py` places it inside the website's own page chrome. |
| `context-graph.js`, `context-graph.css` | The page's script and styles. |
| `assemble.py` | Builds `context-graph.html` from the site's `context.html` (head, header, footer) and `main.html`. Stamps the assets with a hash of their content so browsers never mix old and new files. |
| `layout.py` | Lays out each exported graph once, so the browser only draws. Writes the page's data folder and `index.json`. |
| `questions.spec.json` | The example questions per repository: the text, what each one shows, and the MCP tool and arguments that answer it. |
| `questions.py` | Runs every example question through the real MCP tools and saves the answers, as text and as JSON, for the page. |
| `fill_json.py` | Adds the JSON answers to saved questions that lack them, without asking the others again. |
| `askproxy.py` | `POST /ask`: a typed question for one repository goes to `call_sequence`; with `"scope": "all"`, to `semantic_search` over every repository. |
| `nginx-preview.conf` | Serves the built site and passes `/api/` to the ask proxy. For a local preview. |

## Building

1. Export each repository's snapshot with `python/taffee_context/export.py`. See the [operator guide](../../../docs/guides/operator-guide.md#static-graph-export-for-a-website).
2. Lay the graphs out: `python layout.py <export-dir> <site>/data/context`
3. Save the example answers: `MCP_URL=... MCP_TOKEN=... python questions.py questions.spec.json <export-dir> <site>/data/context`
4. Copy `context-graph.js` and `context-graph.css` into `<site>/assets/`, then run `python assemble.py <site> main.html <site>/context-graph.html`

The site folder must already hold the website (its `context.html`, `assets/site.css` and `assets/site.js`). The generated data is not kept in this repository.

## What the page keeps in the browser

The visitor's own questions are kept in memory. They are written to the browser's local storage only after the visitor agrees, and "Forget all" removes them. Nothing is sent anywhere except the question itself, to the ask proxy.
