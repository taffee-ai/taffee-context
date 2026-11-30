import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSource } from '../ingestion/chunks/collect.ts';
import { graphHash, validateSnapshot, validateSubmodules } from '../ingestion/load/validate-snapshot.ts';
import { inspectSubmodule, inspectableUrl, readSubmodules, resolveSubmoduleUrl } from '../ingestion/submodules.ts';
import type { RepositorySnapshot } from '../types.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const fixture = (): RepositorySnapshot => ({ repoId: 'fixture', commitSHA: A, commitTimestamp: '2026-01-01T00:00:00.000Z',
  repositoryPath: '/fixture', graphifyVersion: '0.9.51', artifactHash: 'c'.repeat(64),
  nodes: [{ id: 'n', label: 'n', kind: 'function', sourceFile: 'a.py', sourceLocation: 'L1' }], edges: [] });

/** A real repo whose commit pins two submodules (gitlinks), one listed in .gitmodules and one not. */
async function repoWithSubmodules(): Promise<{ root: string; sha: string; git: (...a: string[]) => string }> {
  const root = await mkdtemp(join(tmpdir(), 'context-submodules-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture');
  await writeFile(join(root, 'app.py'), 'def main():\n    return 1\n');
  await writeFile(join(root, '.gitmodules'),
    '[submodule "upstream.sdk"]\n\tpath = upstream/sdk\n\turl = https://example.com/org/sdk.git\n' +
    '[submodule "rel"]\n\tpath = vendor/rel\n\turl = ../rel.git\n');
  git('add', '.');
  git('update-index', '--add', '--cacheinfo', `160000,${A},upstream/sdk`);
  git('update-index', '--add', '--cacheinfo', `160000,${B},vendor/rel`);
  git('update-index', '--add', '--cacheinfo', `160000,${A},unlisted`);
  git('commit', '-qm', 'fixture');
  return { root, sha: git('rev-parse', 'HEAD'), git };
}

test('submodule entries are validated: relative paths, exact commits, sorted, bounded', () => {
  assert.deepEqual(validateSubmodules([{ path: 'b', commitSHA: A, url: 'x' }, { path: 'a', commitSHA: B }]).map(s => s.path), ['a', 'b']);
  assert.equal(validateSubmodules([{ path: 'a', commitSHA: A }])[0].url, null);
  assert.throws(() => validateSubmodules([{ path: '../x', commitSHA: A, url: null }]), /relative/);
  assert.throws(() => validateSubmodules([{ path: '/abs', commitSHA: A, url: null }]), /relative/);
  assert.throws(() => validateSubmodules([{ path: '', commitSHA: A, url: null }]), /nonempty/);
  assert.throws(() => validateSubmodules([{ path: 'a', commitSHA: 'main', url: null }]), /full lowercase/);
  assert.throws(() => validateSubmodules([{ path: 'a', commitSHA: A, url: 'u\nv' }]), /url/);
  assert.throws(() => validateSubmodules([{ path: 'a', commitSHA: A, url: null }, { path: 'a', commitSHA: B, url: null }]), /Duplicate/);
  assert.throws(() => validateSubmodules(Array.from({ length: 101 }, (_, i) => ({ path: `p${i}`, commitSHA: A, url: null }))), /More than 100/);
});

test('a snapshot without submodules hashes exactly as before; recorded submodules are part of the hash', () => {
  const plain = fixture();
  assert.equal(graphHash(validateSnapshot(plain)), graphHash(plain));
  assert.ok(!('submodules' in validateSnapshot(plain)));
  const { nodes, edges, ...head } = fixture();
  const withSubs = { ...head, submodules: [{ path: 'upstream/sdk', commitSHA: A, url: 'https://example.com/sdk.git' }], nodes, edges };
  // The extractor's key order and the validator's must agree, or verify would see a different hash.
  assert.equal(graphHash(validateSnapshot(withSubs)), graphHash(withSubs));
  assert.notEqual(graphHash(withSubs), graphHash(plain));
  assert.notEqual(graphHash(withSubs), graphHash({ ...withSubs, submodules: [{ ...withSubs.submodules[0], commitSHA: B }] }));
});

test('readSubmodules records each pinned commit and its .gitmodules URL without fetching anything', async () => {
  const { root, sha } = await repoWithSubmodules();
  try {
    const git = async (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.deepEqual(await readSubmodules(git, sha), [
      { path: 'unlisted', commitSHA: A, url: null },
      { path: 'upstream/sdk', commitSHA: A, url: 'https://example.com/org/sdk.git' },
      { path: 'vendor/rel', commitSHA: B, url: '../rel.git' },
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a repo with no submodules records none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-nosub-'));
  try {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    run('init', '-q'); run('config', 'user.email', 'f@example.invalid'); run('config', 'user.name', 'F');
    await writeFile(join(root, 'a.py'), 'x = 1\n'); run('add', '.'); run('commit', '-qm', 'x');
    assert.deepEqual(await readSubmodules(async args => run(...args)), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('chunk collection no longer refuses a commit with submodules and reads only the parent code', async () => {
  const { root, sha } = await repoWithSubmodules();
  try {
    const files = await collectSource({ repositoryPath: root, commitSHA: sha });
    assert.deepEqual(files.map(f => f.path), ['app.py']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('relative submodule URLs resolve against an https parent, as git does', () => {
  assert.equal(resolveSubmoduleUrl('../rel.git', 'https://github.com/org/parent.git'), 'https://github.com/org/rel.git');
  assert.equal(resolveSubmoduleUrl('./sub.git', 'https://github.com/org/parent'), 'https://github.com/org/parent/sub.git');
  assert.equal(resolveSubmoduleUrl('../rel.git', undefined), null);
  assert.equal(resolveSubmoduleUrl('../rel.git', '/local/path'), null);
  assert.equal(resolveSubmoduleUrl('https://x.example/a.git', undefined), 'https://x.example/a.git');
  assert.equal(resolveSubmoduleUrl(null, 'https://github.com/o/p'), null);
});

test('only plain https URLs to a public host name are ever inspected', () => {
  assert.equal(inspectableUrl('https://github.com/strands-agents/harness-sdk.git').hostname, 'github.com');
  for (const [url, why] of [
    ['http://github.com/o/r', /https only/], ['ssh://git@github.com/o/r', /https only/], ['git@github.com:o/r.git', /https only|not a URL/],
    ['file:///etc', /https only/], ['ext::sh -c touch% /tmp/pwned', /not a URL|https only/],
    ['https://user:pw@github.com/o/r', /credentials/], ['https://127.0.0.1/r', /public name/], ['https://[::1]/r', /public name/],
    ['https://localhost/r', /public name/], ['https://intranet/r', /public name/], ['https://169.254.169.254/latest', /public name/],
  ] as const) assert.throws(() => inspectableUrl(url), why, url);
});

test('inspection skips, without any network call, what it may not fetch', async () => {
  const skip = async (url: string | null, parentUrl?: string) => inspectSubmodule({ path: 'p', commitSHA: A, url }, { parentUrl });
  assert.deepEqual(await skip(null), { path: 'p', commitSHA: A, url: null, resolvedUrl: null, status: 'not-inspected', reason: 'no URL in .gitmodules' });
  assert.equal((await skip('../x.git')).reason, 'relative URL without an https parent URL');
  assert.match((await skip('ext::sh -c id')).reason!, /not a URL|https only/);
  assert.match((await skip('file:///etc/passwd')).reason!, /https only/);
  assert.match((await skip('https://10.0.0.1/x.git')).reason!, /public name/);
});

test('live: inspect a real public submodule (TAFFEE_SUBMODULE_LIVE=1)', { skip: process.env.TAFFEE_SUBMODULE_LIVE !== '1' }, async () => {
  // A small, stable public repo pinned at an exact commit.
  const report = await inspectSubmodule({ path: 'vendor/hello', commitSHA: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
    url: 'https://github.com/octocat/Hello-World.git' });
  assert.equal(report.status, 'inspected', report.reason);
  assert.equal(report.files, 1); assert.equal(report.codeFiles, 0); assert.equal(report.symlinks, 0); assert.deepEqual(report.symlinkPaths, []);
  assert.deepEqual(report.nestedSubmodules, []);
  assert.ok(report.knownBytes! > 0);
});
