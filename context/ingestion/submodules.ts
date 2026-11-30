import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { commitSHA, type SubmoduleRef } from '../types.ts';
import { SEMANTIC_LIMITS, isChunkable } from './chunks/chunker.ts';
import { validateSubmodules } from './load/validate-snapshot.ts';

const exec = promisify(execFile);
type Git = (args: string[]) => Promise<string>;

/** Path -> url from a .gitmodules blob, parsed by git as plain config data (includes are not followed). */
async function gitmodulesUrls(git: Git, rev: string): Promise<Map<string, string>> {
  let listing: string;
  try { listing = await git(['config', '--blob', `${rev}:.gitmodules`, '-z', '--list']); }
  catch { return new Map(); }
  const byName = new Map<string, { path?: string; url?: string }>();
  for (const entry of listing.split('\0').filter(Boolean)) {
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl), value = nl < 0 ? '' : entry.slice(nl + 1);
    const dot = key.lastIndexOf('.');
    if (!key.startsWith('submodule.') || dot <= 'submodule.'.length) continue;
    const name = key.slice('submodule.'.length, dot), field = key.slice(dot + 1);
    if (field !== 'path' && field !== 'url') continue;
    byName.set(name, { ...byName.get(name), [field]: value });
  }
  const urls = new Map<string, string>();
  for (const { path, url } of byName.values()) if (path && url) urls.set(path.replace(/\/+$/, ''), url);
  return urls;
}

/** Tree entries at rev as [mode, oid, path], from NUL-separated ls-tree output. */
function treeEntries(listing: string): { mode: string; oid: string; path: string }[] {
  return listing.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    return { mode, oid, path: line.slice(tab + 1) };
  });
}

/**
 * Submodule entries (git mode 160000) at rev, with each URL read from the same commit's .gitmodules.
 * Nothing is fetched: this only records what the parent pins.
 */
export async function readSubmodules(git: Git, rev = 'HEAD'): Promise<SubmoduleRef[]> {
  const links = treeEntries(await git(['ls-tree', '-r', '-z', rev])).filter(e => e.mode === '160000');
  if (!links.length) return [];
  const urls = await gitmodulesUrls(git, rev);
  return validateSubmodules(links.map(l => ({ path: l.path, commitSHA: l.oid, url: urls.get(l.path) ?? null })));
}

/** Resolves a relative submodule URL (./x, ../x) against the parent's https URL, as git does. */
export function resolveSubmoduleUrl(url: string | null, parentUrl?: string): string | null {
  if (url === null || !/^\.\.?\//.test(url)) return url;
  if (!parentUrl || !parentUrl.startsWith('https://')) return null;
  return new URL(url, parentUrl.replace(/\/+$/, '') + '/').href;
}

/** Only plain https to a named host: no credentials, no IP literals, no localhost. */
export function inspectableUrl(url: string): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('not a URL'); }
  if (parsed.protocol !== 'https:') throw new Error(`scheme ${parsed.protocol} is not inspected (https only)`);
  if (parsed.username || parsed.password) throw new Error('URL carries credentials');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) || host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) throw new Error('host must be a public name');
  return parsed;
}

export interface SubmoduleReport extends SubmoduleRef {
  resolvedUrl: string | null;
  status: 'inspected' | 'not-inspected' | 'failed';
  reason?: string;
  files?: number;
  /** Total bytes of files at or under 1 MiB; larger files were not downloaded and are counted separately. */
  knownBytes?: number;
  filesOver1MiB?: number;
  codeFiles?: number;
  codeBytes?: number;
  codeFilesOver1MiB?: number;
  symlinks?: number;
  /** Up to 20 symlink paths: a separate ingestion refuses any symlink. */
  symlinkPaths?: string[];
  nestedSubmodules?: { path: string; url: string | null }[];
  topExtensions?: { ext: string; files: number; bytes: number }[];
  largestFiles?: { path: string; bytes: number | null }[];
  /** Whether a separate ingestion of this submodule would pass the current bounds. */
  bounds?: { codeFiles: string; codeFileSize: string; symlinks: string; depth: string };
  downloadedBytes?: number;
  elapsedMs?: number;
}

const MiB = 1024 * 1024;
const extension = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '(none)';
};

/**
 * Sizes up a submodule's pinned commit without ingesting it: a depth-1 fetch of that one commit,
 * https only, skipping every blob over 1 MiB (the per-file ingestion bound), no credentials, no
 * redirects, no hooks, no checkout. The temporary clone is deleted afterwards.
 */
export async function inspectSubmodule(ref: SubmoduleRef, options: { parentUrl?: string; timeoutMs?: number } = {}): Promise<SubmoduleReport> {
  const resolvedUrl = resolveSubmoduleUrl(ref.url, options.parentUrl);
  const base: SubmoduleReport = { ...ref, resolvedUrl, status: 'not-inspected' };
  if (resolvedUrl === null) return { ...base, reason: ref.url === null ? 'no URL in .gitmodules' : 'relative URL without an https parent URL' };
  try { inspectableUrl(resolvedUrl); } catch (error) { return { ...base, reason: (error as Error).message }; }
  const sha = commitSHA(ref.commitSHA);
  const started = Date.now();
  const signal = AbortSignal.timeout(options.timeoutMs ?? 180_000);
  const work = await mkdtemp(join(tmpdir(), 'taffee-submodule-'));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_LAZY_FETCH: '1', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' };
  const safe = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'credential.helper=',
    '-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null', '-c', `safe.directory=${work}`];
  const git: Git = async args => (await exec('git', [...safe, ...args],
    { cwd: work, env, signal, encoding: 'utf8', maxBuffer: 64 * MiB })).stdout;
  try {
    await git(['init', '-q', '--bare', '.']);
    try {
      await git(['fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--filter=blob:limit=1m', '--', resolvedUrl, sha]);
    } catch (error) {
      return { ...base, status: 'failed', reason: signal.aborted ? 'timed out' : `fetch failed: ${firstLine(error)}`, elapsedMs: Date.now() - started };
    }
    const entries = treeEntries(await git(['ls-tree', '-r', '-z', sha]));
    const sizes = new Map<string, number>();
    for (const line of (await git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)'])).split('\n')) {
      const [oid, type, size] = line.split(' ');
      if (type === 'blob') sizes.set(oid, Number(size));
    }
    const files = entries.filter(e => e.mode === '100644' || e.mode === '100755');
    const size = (oid: string) => sizes.get(oid) ?? null; // null: over 1 MiB, never downloaded
    const code = files.filter(f => isChunkable(f.path));
    const sum = (list: typeof files) => list.reduce((total, f) => total + (size(f.oid) ?? 0), 0);
    const byExt = new Map<string, { files: number; bytes: number }>();
    for (const f of files) {
      const e = byExt.get(extension(f.path)) ?? { files: 0, bytes: 0 };
      e.files += 1; e.bytes += size(f.oid) ?? 0;
      byExt.set(extension(f.path), e);
    }
    const nested = entries.filter(e => e.mode === '160000');
    const nestedUrls = nested.length ? await gitmodulesUrls(git, sha) : new Map<string, string>();
    const codeOver = code.filter(f => size(f.oid) === null).length;
    const links = entries.filter(e => e.mode === '120000').map(e => e.path);
    const symlinks = links.length;
    const pack = /size-pack: (\d+)/.exec(await git(['count-objects', '-v']));
    return { ...base, status: 'inspected',
      files: files.length, knownBytes: sum(files), filesOver1MiB: files.filter(f => size(f.oid) === null).length,
      codeFiles: code.length, codeBytes: sum(code), codeFilesOver1MiB: codeOver, symlinks, symlinkPaths: links.slice(0, 20),
      nestedSubmodules: nested.map(n => ({ path: n.path, url: nestedUrls.get(n.path) ?? null })),
      topExtensions: [...byExt].map(([ext, v]) => ({ ext, ...v })).sort((a, b) => b.files - a.files).slice(0, 10),
      largestFiles: files.map(f => ({ path: f.path, bytes: size(f.oid) }))
        .sort((a, b) => (b.bytes ?? Infinity) - (a.bytes ?? Infinity)).slice(0, 5),
      bounds: {
        codeFiles: `${code.length} of ${SEMANTIC_LIMITS.maxFiles}: ${code.length <= SEMANTIC_LIMITS.maxFiles ? 'ok' : 'over'}`,
        codeFileSize: codeOver ? `${codeOver} code file(s) over 1 MiB: would fail` : 'ok',
        symlinks: symlinks ? `${symlinks} symlink(s): would fail` : 'ok',
        depth: nested.length ? `${nested.length} nested submodule(s): recorded, never followed (depth 1)` : 'ok',
      },
      downloadedBytes: pack ? Number(pack[1]) * 1024 : undefined, elapsedMs: Date.now() - started };
  } catch (error) {
    return { ...base, status: 'failed', reason: signal.aborted ? 'timed out' : firstLine(error), elapsedMs: Date.now() - started };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function firstLine(error: unknown): string {
  const e = error as { stderr?: string; message?: string };
  const text = (e.stderr || e.message || String(error)).trim();
  return text.split('\n').filter(l => !/^hint:/.test(l))[0]?.slice(0, 300) ?? 'unknown error';
}
