"""Precompute a clustered layout for each exported repo, so the browser only draws.

Communities are placed first (spring layout on the community graph, then overlaps pushed apart), then each
community's members are laid out inside a circle sized by its member count. Seeded, so the same export gives the
same picture.

    python layout.py <export-dir> <out-data-dir>
Writes <out>/<repo>/{graph,meta,layout}.json and <out>/index.json.
"""
import json
import math
import os
import shutil
import sys

import networkx as nx

SEED = 7


def layout(g):
    comm_of = {n["id"]: (n["community"] if n["community"] is not None else -1) for n in g["nodes"]}
    comm = {}
    for nid, c in comm_of.items():
        comm.setdefault(c, []).append(nid)

    C = nx.Graph()
    C.add_nodes_from(comm)
    G = nx.Graph()
    G.add_nodes_from(comm_of)
    for e in g["edges"]:
        a, b = e["source"], e["target"]
        if a not in comm_of or b not in comm_of or a == b:
            continue
        G.add_edge(a, b)
        ca, cb = comm_of[a], comm_of[b]
        if ca != cb:
            C.add_edge(ca, cb, weight=C.get_edge_data(ca, cb, {}).get("weight", 0) + 1)

    radius = {c: math.sqrt(len(m)) * 9 + 10 for c, m in comm.items()}
    pc = nx.spring_layout(C, weight="weight", seed=SEED, iterations=300)
    scale = math.sqrt(sum(r * r for r in radius.values())) * 1.4
    P = {c: [float(pc[c][0]) * scale, float(pc[c][1]) * scale] for c in comm}

    cs = sorted(comm, key=lambda c: -radius[c])
    for _ in range(400):  # push overlapping community circles apart
        moved = False
        for i in range(len(cs)):
            a = cs[i]
            for j in range(i + 1, len(cs)):
                b = cs[j]
                dx, dy = P[b][0] - P[a][0], P[b][1] - P[a][1]
                d = math.hypot(dx, dy) or 0.01
                need = radius[a] + radius[b] + 8
                if d < need:
                    push = (need - d) / 2
                    ux, uy = dx / d, dy / d
                    P[a][0] -= ux * push; P[a][1] -= uy * push
                    P[b][0] += ux * push; P[b][1] += uy * push
                    moved = True
        if not moved:
            break

    out = {}
    for c, members in comm.items():
        cx, cy, r = P[c][0], P[c][1], radius[c]
        if len(members) == 1:
            out[members[0]] = [round(cx, 1), round(cy, 1)]
            continue
        sub = G.subgraph(members)
        pl = nx.spring_layout(sub, seed=SEED, iterations=80)
        m = max(max(abs(v[0]), abs(v[1])) for v in pl.values()) or 1.0
        for nid, (x, y) in pl.items():
            out[nid] = [round(cx + x / m * (r - 4), 1), round(cy + y / m * (r - 4), 1)]
    return out


def main(src, dst):
    os.makedirs(dst, exist_ok=True)
    index = []
    for repo in sorted(os.listdir(src)):
        gp, mp = os.path.join(src, repo, "graph.json"), os.path.join(src, repo, "meta.json")
        if not (os.path.exists(gp) and os.path.exists(mp)):
            continue
        g, meta = json.load(open(gp)), json.load(open(mp))
        pos = layout(g)
        os.makedirs(os.path.join(dst, repo), exist_ok=True)
        shutil.copyfile(gp, os.path.join(dst, repo, "graph.json"))
        shutil.copyfile(mp, os.path.join(dst, repo, "meta.json"))
        sp = os.path.join(src, repo, "sequences.json")
        if os.path.exists(sp):
            shutil.copyfile(sp, os.path.join(dst, repo, "sequences.json"))
        with open(os.path.join(dst, repo, "layout.json"), "w") as f:
            json.dump(pos, f, separators=(",", ":"))
        index.append(meta)
        print(f"{repo}: {len(pos)} positions")
    with open(os.path.join(dst, "index.json"), "w") as f:
        json.dump({"repos": index}, f, indent=1)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
