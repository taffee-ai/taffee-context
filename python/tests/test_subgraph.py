"""Graph tool answers as data (format="json"): the nodes they name, links drawn the way the graph records them, and the
same walk as graphify's text answer.

No database: graphs are built in memory. Needs networkx and graphifyy (both in the taffee-base image).
"""
import unittest

import networkx as nx

from taffee_context import subgraph as sg


def graph():
    """api.handle calls Engine.run and log; Engine.run calls plan and step; plan calls step; util.py imports log.py.
    Communities: 0 = api/log, 1 = engine/plan."""
    G = nx.DiGraph()
    nodes = {
        "api_py": ("api.py", "src/api.py", "L1", 0), "handle": ("handle()", "src/api.py", "L5", 0),
        "log": ("log()", "src/log.py", "L1", 0), "log_py": ("log.py", "src/log.py", "L1", 0),
        "util_py": ("util.py", "src/util.py", "L1", 0),
        "engine_cls": ("Engine", "src/engine.py", "L3", 1), "run": (".run()", "src/engine.py", "L8", 1),
        "plan": ("plan()", "src/plan.py", "L2", 1), "step": ("step()", "src/plan.py", "L9", 1),
    }
    for nid, (label, f, loc, c) in nodes.items():
        G.add_node(nid, id=nid, label=label, source_file=f, source_location=loc, file_type="code", community=c)

    def link(a, b, rel="calls", at="", args=None):
        G.add_edge(a, b, relation=rel, confidence="EXTRACTED", source_file=G.nodes[a]["source_file"], source_location=at,
                   **({"call_args": args} if args is not None else {}))
    link("api_py", "handle", "contains"); link("engine_cls", "run", "method"); link("log_py", "log", "contains")
    link("handle", "run", at="L12", args="job, ctx"); link("handle", "log", at="L10")
    link("run", "plan", at="L20"); link("run", "step", at="L22"); link("plan", "step", at="L4")
    link("util_py", "log_py", "imports_from", at="L1")
    return G


def pairs(out):
    return {(e["from"], e["to"], e["relation"]) for e in out["edges"]}


class SubgraphTests(unittest.TestCase):
    def setUp(self):
        self.G = graph()

    def test_nodes_carry_graph_ids_and_where_they_are(self):
        out = sg.subgraph(self.G, ["run"], seeds=["handle"])
        self.assertEqual([n["id"] for n in out["nodes"]], ["handle", "run"])
        self.assertEqual(out["nodes"][0], {"id": "handle", "label": "handle()", "kind": "code", "file": "src/api.py",
                                           "line": 5, "community": "0", "role": "seed"})
        self.assertNotIn("role", out["nodes"][1])
        self.assertEqual(out["edges"], [{"from": "handle", "to": "run", "relation": "calls", "confidence": "EXTRACTED",
                                         "file": "src/api.py", "line": 12, "args": "job, ctx"}])

    def test_a_link_walked_backwards_is_written_the_way_the_graph_records_it(self):
        out = sg.subgraph(self.G, ["run", "handle"], pairs=[("run", "handle")], induced=False)
        self.assertEqual(pairs(out), {("handle", "run", "calls")})

    def test_unknown_ids_are_dropped_and_large_answers_are_cut(self):
        out = sg.subgraph(self.G, ["nope", "run", "plan", "step"], max_nodes=2)
        self.assertEqual([n["id"] for n in out["nodes"]], ["run", "plan"])
        self.assertEqual(pairs(out), {("run", "plan", "calls")})
        self.assertTrue(out["truncated"])
        self.assertTrue(sg.subgraph(self.G, ["run", "plan", "step"], max_edges=1)["truncated"])

    def test_neighbours_draw_only_the_direct_links(self):
        out = sg.neighbours(self.G, "run")
        self.assertEqual(out["nodes"][0]["id"], "run")
        self.assertEqual(pairs(out), {("engine_cls", "run", "method"), ("handle", "run", "calls"),
                                      ("run", "plan", "calls"), ("run", "step", "calls")})   # not plan -> step
        self.assertEqual(pairs(sg.neighbours(self.G, "run", "method")), {("engine_cls", "run", "method")})

    def test_affected_is_graphifys_walk_with_depths(self):
        from graphify.affected import affected_nodes
        out = sg.affected(self.G, "step", ("calls",), 2)
        expected = {h.node_id: h.depth for h in affected_nodes(self.G, "step", relations=("calls",), depth=2)}
        got = {n["id"]: n.get("depth") for n in out["nodes"] if n.get("role") != "seed"}
        self.assertEqual(got, expected)
        self.assertEqual(got, {"run": 1, "plan": 1, "handle": 2})
        self.assertEqual(pairs(out), {("run", "step", "calls"), ("plan", "step", "calls"), ("handle", "run", "calls"),
                                      ("run", "plan", "calls")})

    def test_affected_from_a_class_goes_through_its_methods(self):
        out = sg.affected(self.G, "engine_cls", ("calls",), 1)
        self.assertEqual({n["id"] for n in out["nodes"]}, {"engine_cls", "run", "handle"})
        self.assertIn(("engine_cls", "run", "method"), pairs(out))

    def test_query_uses_graphifys_seeds_and_walk(self):
        from graphify.serve import _query_graph_text
        out = sg.query(self.G, "plan", "bfs", 1, None)
        seeds = [n["id"] for n in out["nodes"] if n.get("role") == "seed"]
        self.assertEqual(seeds, ["plan"])
        self.assertEqual({n["id"] for n in out["nodes"]}, {"plan", "step"})   # bfs follows successors, as graphify does
        text = _query_graph_text(self.G, "plan", mode="bfs", depth=1)
        for n in out["nodes"]:
            self.assertIn(n["label"], text)
        self.assertEqual(sg.query(self.G, "zzzz nothing", "bfs", 2, None)["nodes"], [])

    def test_path_follows_direction_unless_told_not_to(self):
        out = sg.path(self.G, "handle", "step", 8, False)
        self.assertEqual(out["hops"], 2)
        self.assertEqual([n["id"] for n in out["nodes"]][:2], ["handle", "step"])
        self.assertIsNone(sg.path(self.G, "step", "handle", 8, False))
        back = sg.path(self.G, "step", "handle", 8, True)
        self.assertEqual(back["hops"], 2)
        self.assertTrue(all(self.G.has_edge(e["from"], e["to"]) for e in back["edges"]))
        self.assertIsNone(sg.path(self.G, "handle", "step", 1, False))

    def test_community_has_its_members_and_inner_links(self):
        out = sg.community(self.G, "1")
        self.assertEqual({n["id"] for n in out["nodes"]}, {"engine_cls", "run", "plan", "step"})
        self.assertNotIn(("handle", "run", "calls"), pairs(out))
        self.assertIn(("plan", "step", "calls"), pairs(out))


if __name__ == "__main__":
    unittest.main()
