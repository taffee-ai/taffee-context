"""Static graph export: rebuild, shape, community names, the portability check and the write step.

Uses a fake read store, so no database is needed. Needs graphify and networkx (present in the taffee-base image).
"""
import json
import tempfile
import unittest
from pathlib import Path

from taffee_context.export import ExportError, build_export, check_portable, rebuild_graph, write_export
from taffee_context.storage import NotFound

SHA = "ab" * 20


def _node(nid, label, file, loc, community):
    return {"id": nid, "label": label, "file_type": "code", "source_file": file, "source_location": loc,
            "community": community}


def _link(a, b, relation="calls", confidence="EXTRACTED"):
    return {"source": a, "target": b, "relation": relation, "confidence": confidence,
            "source_file": "", "source_location": ""}


NODES = [
    _node("svc_py", "svc.py", "app/svc.py", "L1", 0),
    _node("svc_order", "OrderService", "app/svc.py", "L10", 0),
    _node("svc_order_pay", ".pay()", "app/svc.py", "L20", 0),
    _node("db_py", "db.py", "app/db.py", "L1", 1),
    _node("db_save", "save()", "app/db.py", "L5", 1),
]
LINKS = [
    _link("svc_py", "svc_order", "contains"),
    _link("svc_order", "svc_order_pay", "method"),
    _link("svc_order_pay", "db_save"),
    _link("svc_order", "db_save"),
    _link("db_py", "db_save", "contains"),
]


class FakeStore:
    """The read methods build_export uses, over one in-memory snapshot."""

    def __init__(self, nodes=NODES, links=LINKS, native=True):
        self.nodes, self.links, self.native = nodes, links, native

    def resolve_snapshot(self, repo, commit=None):
        if repo != "demo" or (commit and not SHA.startswith(commit)):
            raise NotFound(f"no ready snapshot for repo '{repo}' (see list_repos)")
        return SHA

    def read_graph(self, repo, sha):
        return {"nodes": [{"ord": i, "id": n["id"], "p": json.dumps(n) if self.native else None}
                          for i, n in enumerate(self.nodes)],
                "edges": [{"ord": i, "p": json.dumps(e)} for i, e in enumerate(self.links)]}

    def stats(self, repo, sha):
        return {"nodes": {"nodes": len(self.nodes), "communities": 2}, "edges": [], "chunks": 7}

    def list_repos_page(self, query, limit, offset, all_commits):
        rows = [{"repo": "demo", "commit": SHA, "committed": "2026-11-27T17:57:16.000Z"},
                {"repo": "demo-other", "commit": SHA, "committed": "2020-01-01T00:00:00.000Z"}]
        return len(rows), rows[offset:offset + limit]


class RebuildTests(unittest.TestCase):
    def test_rebuild_keeps_every_node_and_link(self):
        G = rebuild_graph(FakeStore(), "demo", SHA)
        self.assertEqual(G.number_of_nodes(), 5)
        self.assertEqual(G.number_of_edges(), 5)
        self.assertEqual(G.nodes["svc_order"]["source_location"], "L10")

    def test_call_arguments_stored_on_the_edge_come_back_on_the_graph(self):
        store = FakeStore()
        real = store.read_graph

        def with_args(repo, sha):
            data = real(repo, sha)
            data["edges"][2]["args"] = "amount, currency"   # svc_order_pay -> db_save
            return data
        store.read_graph = with_args
        G = rebuild_graph(store, "demo", SHA)
        self.assertEqual(G["svc_order_pay"]["db_save"]["call_args"], "amount, currency")
        self.assertNotIn("call_args", G["svc_order"]["db_save"])

    def test_snapshot_without_native_properties_is_refused(self):
        with self.assertRaises(ExportError):
            rebuild_graph(FakeStore(native=False), "demo", SHA)

    def test_export_error_is_a_value_error_so_mcp_tools_still_report_it(self):
        self.assertTrue(issubclass(ExportError, ValueError))


class BuildExportTests(unittest.TestCase):
    def setUp(self):
        self.graph, self.meta = build_export(FakeStore(), "demo", None, "2026-11-29T00:00:00Z", "0.9.51")

    def test_nodes_are_sorted_and_lines_parsed(self):
        ids = [n["id"] for n in self.graph["nodes"]]
        self.assertEqual(ids, sorted(ids))
        order = next(n for n in self.graph["nodes"] if n["id"] == "svc_order")
        self.assertEqual(order, {"id": "svc_order", "label": "OrderService", "kind": "code", "file": "app/svc.py",
                                 "line": 10, "community": 0, "degree": 3})

    def test_communities_are_named_by_their_hub(self):
        names = {c["id"]: c["name"] for c in self.graph["communities"]}
        self.assertEqual(names[0], "OrderService")
        self.assertEqual(names[1], "save")  # graphify drops the trailing ()

    def test_meta_counts_and_commit(self):
        m = self.meta
        self.assertEqual((m["repo"], m["commit"], m["commitShort"]), ("demo", SHA, SHA[:7]))
        self.assertEqual(m["commitDate"], "2026-11-27T17:57:16.000Z")
        self.assertEqual((m["nodes"], m["edges"], m["communities"], m["chunks"]), (5, 5, 2, 7))
        self.assertEqual(m["graphifyVersion"], "0.9.51")
        self.assertEqual(m["submodules"], [])

    def test_meta_lists_pinned_submodules(self):
        store = FakeStore()
        pinned = [{"path": "upstream/sdk", "commit": "b" * 40, "url": "https://example.com/sdk.git"}]
        store.stats = lambda repo, sha: {"nodes": {"nodes": 5, "communities": 2}, "edges": [], "chunks": 7, "submodules": pinned}
        _, meta = build_export(store, "demo", None, "2026-11-29T00:00:00Z")
        self.assertEqual(meta["submodules"], pinned)

    def test_god_nodes_skip_file_nodes(self):
        labels = [g["label"] for g in self.graph["godNodes"]]
        self.assertIn("OrderService", labels)
        self.assertNotIn("svc.py", labels)

    def test_unknown_repo_raises_not_found(self):
        with self.assertRaises(NotFound):
            build_export(FakeStore(), "nope")

    def test_file_outside_the_repository_is_refused(self):
        bad = NODES + [_node("x", "X", "/state/work/demo/x.py", "L1", 1)]
        with self.assertRaises(ExportError):
            build_export(FakeStore(nodes=bad), "demo")


class PortableTests(unittest.TestCase):
    def test_clean_export_passes(self):
        graph, meta = build_export(FakeStore(), "demo")
        self.assertEqual(check_portable(graph) + check_portable(meta), [])

    def test_build_machine_strings_are_caught(self):
        for s in ["/Users/someone/repo/a.py", "/state/work/demo/abc", "see /tmp/x", "C:\\work\\a.py",
                  "~/repo", "host 192.168.1.20", "10.0.0.7:8080"]:
            self.assertTrue(check_portable({"label": s}), s)

    def test_routes_and_repo_paths_are_not_flagged(self):
        for s in ["GET /api/users", "app/svc.py", "context/serving/mcp/server.py", "v1.2.3", ".approve()"]:
            self.assertEqual(check_portable({"label": s}), [], s)

    def test_forbidden_terms_are_case_insensitive(self):
        self.assertTrue(check_portable({"label": "built on Box-One"}, ["box-one"]))
        self.assertEqual(check_portable({"label": "OrderService"}, ["box-one", "  "]), [])


class WriteTests(unittest.TestCase):
    def test_writes_both_files_with_a_hash_and_is_stable(self):
        graph, meta = build_export(FakeStore(), "demo", None, "2026-11-29T00:00:00Z")
        with tempfile.TemporaryDirectory() as d:
            target = write_export(Path(d), graph, meta)
            first = (target / "graph.json").read_bytes()
            m = json.loads((target / "meta.json").read_text())
            self.assertEqual(m["graphBytes"], len(first))
            write_export(Path(d), *build_export(FakeStore(), "demo", None, "2026-11-29T00:00:00Z"))
            self.assertEqual((target / "graph.json").read_bytes(), first)

    def test_nothing_is_written_when_a_check_fails(self):
        graph, meta = build_export(FakeStore(), "demo")
        graph["nodes"][0]["label"] = "/Users/someone/secret"
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ExportError):
                write_export(Path(d), graph, meta)
            self.assertEqual(list(Path(d).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
