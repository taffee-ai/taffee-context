"""Call sequences from the code graph: order, depth, repeats, recursion, lifelines, where to start, and the export file.

No database: graphs are built in memory. Needs networkx (present in the taffee-base image).
"""
import unittest

import networkx as nx

from taffee_context.sequence import as_text, best_start, call_sequence, calls_of, lifeline, resolve


def graph():
    """api.handle calls Engine.run (L12) then log (L10, so log comes first); Engine.run calls plan, then step twice
    over (one edge), then itself; plan calls step; a JSON schema key is also called 'engine'."""
    G = nx.DiGraph()
    nodes = {
        "api_py": ("api.py", "src/api.py", "L1"), "handle": ("handle()", "src/api.py", "L5"),
        "log": ("log()", "src/log.py", "L1"), "engine_cls": ("Engine", "src/engine.py", "L3"),
        "run": (".run()", "src/engine.py", "L8"), "plan": ("plan()", "src/plan.py", "L2"),
        "step": ("step()", "src/plan.py", "L9"), "schema_engine": ("engine", "docs/schema.json", "L4"),
        "err": ("ValueError", "", ""), "t_handle": ("test_handle()", "tests/test_api.py", "L3"),
    }
    for nid, (label, f, loc) in nodes.items():
        G.add_node(nid, label=label, source_file=f, source_location=loc, file_type="code")

    def link(a, b, rel="calls", at="", args=None):
        G.add_edge(a, b, relation=rel, source_location=at, **({"call_args": args} if args is not None else {}))
    link("api_py", "handle", "contains"); link("engine_cls", "run", "method")
    link("handle", "run", at="L12", args="job, ctx"); link("handle", "log", at="L10", args="")
    link("run", "plan", at="L20"); link("run", "step", at="L22"); link("run", "run", at="L30"); link("run", "err", at="L25")
    link("plan", "step", at="L4")
    link("t_handle", "handle", at="L4")
    return G


class SequenceTests(unittest.TestCase):
    def setUp(self):
        self.G = graph()

    def test_calls_come_in_source_order(self):
        self.assertEqual([t for _, t in calls_of(self.G, "handle")], ["log", "run"])
        self.assertEqual([t for _, t in calls_of(self.G, "run")], ["plan", "step", "err", "run"])

    def test_depth_one_shows_only_direct_calls(self):
        seq = call_sequence(self.G, "handle", depth=1)
        self.assertEqual([(s["from"], s["to"]) for s in seq["steps"]], [("handle", "log"), ("handle", "run")])

    def test_depth_first_with_repeats_and_recursion(self):
        seq = call_sequence(self.G, "handle", depth=3)
        got = [(s["from"], s["to"], s["depth"], s["repeat"], s["recursive"]) for s in seq["steps"]]
        self.assertEqual(got, [
            ("handle", "log", 1, False, False),
            ("handle", "run", 1, False, False),
            ("run", "plan", 2, False, False),
            ("plan", "step", 3, False, False),
            ("run", "step", 2, False, False),   # step calls nothing, so it was never expanded: not a repeat
            ("run", "err", 2, False, False),
            ("run", "run", 2, False, True),     # recursion is marked and not followed
        ])
        self.assertEqual(seq["steps"][1]["line"], 12)
        self.assertFalse(seq["truncated"])

    def test_a_function_expanded_once_is_marked_again_later(self):
        G = self.G
        G.add_node("other", label="other()", source_file="src/api.py", source_location="L40")
        G.add_edge("handle", "other", relation="calls", source_location="L14")
        G.add_edge("other", "run", relation="calls", source_location="L41")
        seq = call_sequence(G, "handle", depth=3)
        again = [s for s in seq["steps"] if s["from"] == "other"]
        self.assertEqual([(s["to"], s["repeat"]) for s in again], [("run", True)])

    def test_max_steps_truncates(self):
        seq = call_sequence(self.G, "handle", depth=3, max_steps=3)
        self.assertEqual(len(seq["steps"]), 3)
        self.assertTrue(seq["truncated"])

    def test_bounds_are_clamped(self):
        seq = call_sequence(self.G, "handle", depth=99, max_steps=10_000)
        self.assertEqual(seq["depth"], 4)

    def test_lifelines_are_classes_for_methods_files_otherwise(self):
        self.assertEqual(lifeline(self.G, "run"), ("class:engine_cls", "Engine"))
        self.assertEqual(lifeline(self.G, "plan"), ("file:src/plan.py", "plan.py"))
        self.assertEqual(lifeline(self.G, "err"), ("external", "(outside the repo)"))
        seq = call_sequence(self.G, "handle", depth=2)
        self.assertEqual([p["label"] for p in seq["participants"]], ["api.py", "log.py", "Engine", "plan.py", "(outside the repo)"])
        self.assertEqual(seq["nodes"]["run"]["lifeline"], "class:engine_cls")

    def test_where_a_sequence_starts(self):
        self.assertEqual(best_start(self.G, "handle"), "handle")
        self.assertEqual(best_start(self.G, "engine_cls"), "run")      # a class starts at its busiest method
        self.assertEqual(best_start(self.G, "api_py"), "handle")       # a file starts at its busiest member
        self.assertIsNone(best_start(self.G, "step"))
        self.assertIsNone(best_start(self.G, "schema_engine"))

    def test_names_resolve_to_code_that_calls_before_schema_keys(self):
        self.assertEqual(resolve(self.G, "Engine")[0], "engine_cls")   # exact case wins over the schema key 'engine'
        self.assertEqual(resolve(self.G, "engine"), ["schema_engine", "engine_cls"])
        # where the tool starts: the first match that leads to code that calls something, so never the schema key
        self.assertEqual(next(s for s in (best_start(self.G, n) for n in resolve(self.G, "engine")) if s), "run")
        self.assertEqual(resolve(self.G, "handle"), ["handle"])         # the id itself
        self.assertEqual(resolve(self.G, "plan")[0], "plan")
        self.assertEqual(resolve(self.G, "run")[0], "run")              # ".run()" matches "run"
        self.assertEqual(resolve(self.G, "nothing"), [])

    def test_arguments_captured_at_ingestion_ride_along(self):
        steps = call_sequence(self.G, "handle", depth=1)["steps"]
        self.assertEqual([(s["to"], s["args"]) for s in steps], [("log", ""), ("run", "job, ctx")])
        self.assertIsNone(call_sequence(self.G, "plan", depth=1)["steps"][0]["args"])  # not captured

    def test_text_says_it_is_static_and_flags_recursion(self):
        out = as_text(call_sequence(self.G, "handle", depth=2), "[demo @ abc] call sequence")
        self.assertIn("not a recorded run", out)
        self.assertIn("handle() -> .run(job, ctx)   at src/api.py:L12", out)
        self.assertIn("handle() -> log()   at src/api.py:L10", out)
        self.assertIn("(recursion)", out)


class ExportSequencesTests(unittest.TestCase):
    def test_argument_text_that_looks_like_machine_data_is_left_out(self):
        from taffee_context.export import build_sequences
        import taffee_context.export as ex
        G = graph()
        G["handle"]["run"]["call_args"] = '"/home/someone/work", job'
        real = ex.rebuild_graph
        ex.rebuild_graph = lambda store, repo, sha: G
        try:
            doc = build_sequences(None, "demo", "ab" * 20, forbidden=["secretbox"])
        finally:
            ex.rebuild_graph = real
        self.assertEqual(doc["sequences"]["handle"][1], ["handle", "run", 12, 1, 0, None])
        self.assertGreaterEqual(doc["argumentsLeftOut"], 1)

    def test_export_covers_code_outside_tests_with_the_same_steps(self):
        from taffee_context.export import build_sequences
        import taffee_context.export as ex
        G = graph()
        real = ex.rebuild_graph
        ex.rebuild_graph = lambda store, repo, sha: G
        try:
            doc = build_sequences(None, "demo", "ab" * 20)
        finally:
            ex.rebuild_graph = real
        self.assertEqual(sorted(doc["sequences"]), ["handle", "plan", "run"])   # test_handle is left out
        self.assertEqual(doc["sequences"]["handle"][:2], [["handle", "log", 10, 1, 0, ""], ["handle", "run", 12, 1, 0, "job, ctx"]])
        self.assertIn(["run", "run", 30, 1, 2, None], doc["sequences"]["run"])
        self.assertEqual(doc["argumentsLeftOut"], 0)
        self.assertEqual(doc["lifelines"]["run"], ["class:engine_cls", "Engine"])
        self.assertIn("not a recorded run", doc["note"])


if __name__ == "__main__":
    unittest.main()
