"""Assemble the public page for the Worker's static files from the graph page source and the website's chrome.

    python prod_page.py <site-dir> <graph-page-dir> <data-dir> <public-dir>

<site-dir> is taffee-brand's website/ folder at a committed version (read only). Writes <public-dir>/: the page
(context-graph.html), its script and styles, the few site assets the header and footer use, the favicons, and the
generated data under data/context/. The "Local preview" badge is dropped, and the site's own links point to
https://taffeeai.com, since this page is served from a different address than the rest of the site.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

SITE_URL = "https://taffeeai.com/"
SITE_ASSETS = ["site.css", "site.js", "taffee-wordmark-on-dark.svg", "taffee-mark.png"]


def main(site: str, page: str, data: str, public: str) -> None:
    if os.path.exists(public):
        shutil.rmtree(public)
    os.makedirs(os.path.join(public, "assets"))
    for name in SITE_ASSETS:
        shutil.copy(os.path.join(site, "assets", name), os.path.join(public, "assets", name))
    shutil.copytree(os.path.join(site, "favicons"), os.path.join(public, "favicons"))
    for name in ("context-graph.js", "context-graph.css"):
        shutil.copy(os.path.join(page, name), os.path.join(public, "assets", name))
    shutil.copy(os.path.join(site, "context.html"), os.path.join(public, "context.html"))  # assemble.py reads it

    main_html = open(os.path.join(page, "main.html"), encoding="utf-8").read()
    main_html = re.sub(r'\s*<span class="badge badge-design">Local preview</span>', "", main_html)
    with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False, encoding="utf-8") as f:
        f.write(main_html)
    out = os.path.join(public, "context-graph.html")
    subprocess.run([sys.executable, os.path.join(page, "assemble.py"), public, f.name, out], check=True)
    os.unlink(f.name)
    os.unlink(os.path.join(public, "context.html"))

    html = open(out, encoding="utf-8").read()
    # The site's other pages live at taffeeai.com: href="pillars.html" -> https://taffeeai.com/pillars.html
    html = re.sub(r'href="(?!https?:|#|/|context-graph\.html)([A-Za-z0-9_-]+\.html)', rf'href="{SITE_URL}\1', html)
    html = re.sub(r'action="/auth/', f'action="{SITE_URL}auth/', html)
    open(out, "w", encoding="utf-8").write(html)

    shutil.copytree(data, os.path.join(public, "data", "context"))
    print(f"wrote {out} and {sum(len(fs) for _, _, fs in os.walk(public))} files under {public}")


if __name__ == "__main__":
    main(*sys.argv[1:5])
