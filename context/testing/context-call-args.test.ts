import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_CALL_ARGS, addCallArguments, callArguments } from '../ingestion/extract/code/call-args.ts';
import { graphHash, validateSnapshot } from '../ingestion/load/validate-snapshot.ts';
import type { GraphEdge, RepositorySnapshot } from '../types.ts';

const at = (src: string, line: number, callee: string) => callArguments(src.split('\n'), line, callee);

test('arguments are read as written, for Python, TypeScript and Rust call shapes', () => {
  assert.equal(at('    self.store.save(order, retries=3)', 1, 'save()'), 'order, retries=3');
  assert.equal(at('x = engine.run(job)', 1, '.run()'), 'job');
  assert.equal(at('let e = Engine::new(cfg.clone(), &rt)?;', 1, '.new()'), 'cfg.clone(), &rt');
  assert.equal(at('let m = parse::<Manifest>(text)?;', 1, 'parse()'), 'text');
  assert.equal(at('const r = await fetchUrl<Repo>(source, sha, dest);', 1, 'fetchUrl()'), 'source, sha, dest');
  assert.equal(at('println!("{}", x);', 1, 'println'), '"{}", x');
  assert.equal(at('const e = new ApiError(400, msg);', 1, 'ApiError'), '400, msg');
});

test('calls spread over lines, nested brackets and brackets inside strings', () => {
  assert.equal(at('  await runPipeline(job,\n    workspace,\n    (s) => setStep(s),\n  );', 1, 'runPipeline()'), 'job, workspace, (s) => setStep(s)');
  assert.equal(at('log("a (b", { k: [1, 2] }, \'c)\')', 1, 'log()'), '"a (b", { k: [1, 2] }, \'c)\'');
  assert.equal(at('f("say \\"hi\\" (x)")', 1, 'f()'), '"say \\"hi\\" (x)"');
});

test('no arguments is "", a call that is not on the line or never closes is null', () => {
  assert.equal(at('    finish()', 1, 'finish()'), '');
  assert.equal(at('x = 1\nfinish()', 1, 'finish()'), null);           // the call is on the next line
  assert.equal(at('open(a, b', 1, 'open()'), null);                    // never closes within the lines read
  assert.equal(at('refinish(a)', 1, 'finish()'), null);                // part of another name
  assert.equal(at('a', 5, 'a()'), null);
});

test('long arguments are cut with an ellipsis and control characters never get through', () => {
  const long = at(`f(${'x'.repeat(5000)})`, 1, 'f()')!;
  assert.equal(long.length, MAX_CALL_ARGS); assert.ok(long.endsWith('…'));
  assert.equal(at('f(a,\tb\u0001c)', 1, 'f()'), 'a, b c');
});

function edge(source: string, target: string, line: number, file = 'src/app.py', relation = 'calls'): GraphEdge {
  return { source, target, relation, confidence: 'EXTRACTED', sourceFile: file, sourceLocation: `L${line}` };
}

test('addCallArguments fills calls from the checkout, leaves the rest alone, and stops at the snapshot total', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-args-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/app.py'), 'def main():\n    save(order, 3)\n    load("key")\n');
    const nodes = [{ id: 'main', label: 'main()', kind: 'code', sourceFile: 'src/app.py', sourceLocation: 'L1' },
      { id: 'save', label: 'save()', kind: 'code', sourceFile: 'src/db.py', sourceLocation: 'L1' },
      { id: 'load', label: 'load()', kind: 'code', sourceFile: 'src/db.py', sourceLocation: 'L5' }];
    const edges = [edge('main', 'save', 2), edge('main', 'load', 3), edge('main', 'save', 2, 'src/app.py', 'references'),
      edge('main', 'load', 3, 'src/missing.py')];
    const all = await addCallArguments(root, nodes, edges);
    assert.deepEqual(all.edges.map(e => e.args), ['order, 3', '"key"', undefined, undefined]);
    assert.equal(all.capped, false);
    const some = await addCallArguments(root, nodes, edges, 9);    // room for 'order, 3' (8) but not '"key"' (5 more)
    assert.deepEqual(some.edges.map(e => e.args), ['order, 3', undefined, undefined, undefined]);
    assert.equal(some.capped, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('arguments are part of the snapshot: validated, kept in order and in the graph hash', () => {
  const base: RepositorySnapshot = { repoId: 'r', commitSHA: 'a'.repeat(40), commitTimestamp: '2026-01-01T00:00:00.000Z',
    repositoryPath: '/x', graphifyVersion: '0.9.51',
    nodes: [{ id: 'a', label: 'a()', kind: 'code', sourceFile: 'a.py', sourceLocation: 'L1' },
      { id: 'b', label: 'b()', kind: 'code', sourceFile: 'a.py', sourceLocation: 'L5' }],
    edges: [{ ...edge('a', 'b', 2, 'a.py'), nativeOrder: 0, nativePropertiesJson: '{}', args: 'x, y' }] };
  const v = validateSnapshot(base);
  assert.equal(v.edges[0].args, 'x, y');
  assert.equal(graphHash(v), graphHash(base));
  assert.notEqual(graphHash(base), graphHash({ ...base, edges: [{ ...base.edges[0], args: 'x' }] }));
  assert.throws(() => validateSnapshot({ ...base, edges: [{ ...base.edges[0], args: 'a\nb' }] }), /call arguments/);
  assert.throws(() => validateSnapshot({ ...base, edges: [{ ...base.edges[0], args: 'x'.repeat(1001) }] }), /call arguments/);
  assert.equal(validateSnapshot({ ...base, callArgsCapped: true }).callArgsCapped, true);
  assert.throws(() => validateSnapshot({ ...base, callArgsCapped: false as unknown as true }), /callArgsCapped/);
});
