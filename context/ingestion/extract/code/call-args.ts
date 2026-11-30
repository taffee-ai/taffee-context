import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { GraphEdge, GraphNode } from '../../../types.ts';

/** Longest argument text kept for one call; longer text is cut and ends with "…". */
export const MAX_CALL_ARGS = 1000;
/** Total argument text kept for one snapshot; past it, the remaining calls get none and the snapshot says so. */
export const MAX_SNAPSHOT_CALL_ARGS = 8 * 1024 * 1024;
const MAX_SOURCE_BYTES = 1024 * 1024;
const LOOKAHEAD_LINES = 40;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The arguments of the call to `callee` that starts on `line` (1-based), as written in the source: not runtime
 * values. Whitespace is collapsed. "" for a call with no arguments; null when the call is not found on that line or
 * runs past the lines read.
 */
export function callArguments(lines: string[], line: number, callee: string): string | null {
  let name = callee.trim().replace(/^\.+/, '');
  if (name.endsWith('()')) name = name.slice(0, -2);
  name = name.split('::').pop()!.split('.').pop()!;
  if (!name || !Number.isInteger(line) || line < 1 || line > lines.length) return null;
  const first = lines[line - 1];
  const text = lines.slice(line - 1, line - 1 + LOOKAHEAD_LINES).join('\n');
  // name, optional generics (Rust turbofish ::<T>, TS <T>), optional macro bang, then "("
  const re = new RegExp(`(?<![\\w$])${escape(name)}\\s*(?:::<[^()]*?>|<[^<>()]*>)?\\s*!?\\s*\\(`, 'g');
  const m = re.exec(text);
  if (!m || m.index >= first.length) return null;  // only a call that starts on the call line
  let depth = 1, i = m.index + m[0].length, quote: string | null = null, out = '';
  while (i < text.length && depth) {
    const c = text[i];
    if (quote) {
      if (c === '\\') { out += text.slice(i, i + 2); i += 2; continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (!depth) break; }
    out += c; i++;
  }
  if (depth) return null;
  const args = out.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/,$/, '').trim();
  return args.length <= MAX_CALL_ARGS ? args : args.slice(0, MAX_CALL_ARGS - 1) + '…';
}

/**
 * Adds `args` to every `calls` edge whose call site can be read in the checkout: the caller's file at the edge's
 * line. Files are read once each, only inside the checkout (paths are already repository-relative), and skipped
 * over 1 MiB. Stops adding text past the snapshot total and reports that it did.
 */
export async function addCallArguments(checkout: string, nodes: GraphNode[], edges: GraphEdge[],
  maxTotal = MAX_SNAPSHOT_CALL_ARGS): Promise<{ edges: GraphEdge[]; capped: boolean }> {
  const label = new Map(nodes.map(n => [n.id, n.label]));
  const files = new Map<string, string[] | null>();
  const read = async (file: string) => {
    if (!files.has(file)) {
      let lines: string[] | null = null;
      try {
        const path = join(checkout, file);
        if ((await stat(path)).size <= MAX_SOURCE_BYTES) lines = (await readFile(path, 'utf8')).split(/\r\n|\r|\n/);
      } catch { lines = null; }
      files.set(file, lines);
    }
    return files.get(file)!;
  };
  let total = 0, capped = false;
  const out: GraphEdge[] = [];
  for (const e of edges) {
    const at = /^L(\d+)$/.exec(e.sourceLocation);
    if (e.relation !== 'calls' || !e.sourceFile || !at || capped) { out.push(e); continue; }
    const lines = await read(e.sourceFile);
    const args = lines ? callArguments(lines, Number(at[1]), label.get(e.target) ?? e.target) : null;
    if (args === null) { out.push(e); continue; }
    if (total + args.length > maxTotal) { capped = true; out.push(e); continue; }
    total += args.length;
    out.push({ ...e, args });
  }
  return { edges: out, capped };
}
