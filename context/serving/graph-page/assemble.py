"""Build context-graph.html from the site's own context.html chrome (head, header, footer) and main.html."""
import hashlib, sys

site, main_file, out = sys.argv[1], sys.argv[2], sys.argv[3]
page = open(f"{site}/context.html", encoding="utf-8").read()
head, rest = page.split("<main>", 1)
_, tail = rest.split("</main>", 1)
head = head.replace("<title>Context — Taffee</title>", "<title>Code graph · Context — Taffee</title>")
head = head.replace('<link rel="stylesheet" href="assets/site.css">',
                    '<link rel="stylesheet" href="assets/site.css">\n  <link rel="stylesheet" href="assets/context-graph.css">')
tail = tail.replace('<script src="assets/site.js"></script>',
                    '<script src="assets/site.js"></script>\n  <script src="assets/context-graph.js"></script>')
def ver(name):  # cache-busting stamp from the file's content, so browsers never mix old and new assets
    return hashlib.sha256(open(f"{site}/assets/{name}", "rb").read()).hexdigest()[:10]
head = head.replace('href="assets/context-graph.css"', f'href="assets/context-graph.css?v={ver("context-graph.css")}"')
tail = tail.replace('src="assets/context-graph.js"', f'src="assets/context-graph.js?v={ver("context-graph.js")}"')
main = open(main_file, encoding="utf-8").read().strip()
open(out, "w", encoding="utf-8").write(head.rstrip() + "\n" + main + tail)
print("wrote", out)
