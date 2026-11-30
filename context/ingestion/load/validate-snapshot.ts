import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { commitSHA, requiredText, snapshotId, type GraphEdge, type GraphNode, type RepositorySnapshot, type SubmoduleRef } from '../../types.ts';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected graph object');
  return value as Record<string, unknown>;
}
function optionalText(value: unknown, name: string): string {
  return value == null || value === '' ? '' : requiredText(value, name, 4096);
}
function sourceFile(value: unknown): string {
  const path = optionalText(value, 'sourceFile');
  if (path && (posix.isAbsolute(path) || path.includes('\\') || path.split('/').includes('..') || /^[A-Za-z]:/.test(path))) {
    throw new Error('sourceFile must be a repository-relative path');
  }
  return path;
}
function nativeOrder(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid native order');
  return value;
}
function artifactHash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid artifactHash');
  return value;
}
function capped(value: unknown): true {
  if (value !== true) throw new Error('callArgsCapped must be true when present');
  return true;
}
function callArgs(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1000 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid call arguments');
  return value;
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const MAX_SUBMODULES = 100;
/** Validates recorded submodule entries: repository-relative paths, exact commits, URLs as plain text. Sorted by path. */
export function validateSubmodules(value: unknown): SubmoduleRef[] {
  if (!Array.isArray(value)) throw new Error('submodules must be an array');
  if (value.length > MAX_SUBMODULES) throw new Error(`More than ${MAX_SUBMODULES} submodules`);
  const out = value.map(item => {
    const s = object(item);
    const path = sourceFile(s.path);
    if (!path) throw new Error('submodule path must be nonempty');
    return { path, commitSHA: commitSHA(s.commitSHA), url: s.url == null ? null : requiredText(s.url, 'submodule url', 2048) };
  }).sort((a, b) => compare(a.path, b.path));
  if (new Set(out.map(s => s.path)).size !== out.length) throw new Error('Duplicate submodule paths');
  return out;
}
export function normalizeGraph(raw: unknown): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const graph = object(raw);
  const native = Array.isArray(graph.links);
  const rawEdges = native ? graph.links : graph.edges;
  if (!Array.isArray(graph.nodes) || !Array.isArray(rawEdges)) throw new Error('Expected nodes and links/edges arrays');
  if (graph.nodes.length > 50_000 || rawEdges.length > 200_000) throw new Error('Snapshot exceeds bounded ingestion capacity');
  const nodes = graph.nodes.map((value, index) => {
    const n = object(value);
    return { id: requiredText(n.id, 'node id'), label: requiredText(n.label ?? n.id, 'label'),
      kind: optionalText(n.kind ?? n.type ?? n.entity_type ?? n.file_type, 'kind'),
      sourceFile: sourceFile(n.sourceFile ?? n.source_file),
      sourceLocation: optionalText(n.sourceLocation ?? n.source_location, 'sourceLocation'),
      ...(n.community == null ? {} : { community: optionalText(String(n.community), 'community') }),
      ...(native ? { nativeOrder: index, nativePropertiesJson: JSON.stringify(n) }
        : { ...(n.nativeOrder === undefined ? {} : { nativeOrder: nativeOrder(n.nativeOrder) }),
          ...(n.nativePropertiesJson === undefined ? {} : { nativePropertiesJson: requiredText(n.nativePropertiesJson, 'nativePropertiesJson', 256_000) }) }) };
  });
  const ids = new Set(nodes.map(n => n.id));
  if (ids.size !== nodes.length) throw new Error('Duplicate node IDs');
  const edges = rawEdges.map((value, index) => {
    const e = object(value);
    const source = requiredText(e.source, 'edge source'), target = requiredText(e.target, 'edge target');
    if (!ids.has(source) || !ids.has(target)) throw new Error('Dangling edge endpoint');
    return { source, target, relation: requiredText(e.relation, 'relation'),
      confidence: optionalText(e.confidence, 'confidence'),
      sourceFile: sourceFile(e.sourceFile ?? e.source_file),
      sourceLocation: optionalText(e.sourceLocation ?? e.source_location, 'sourceLocation'),
      ...(e.context == null ? {} : { context: optionalText(e.context, 'context') }),
      ...(native ? { nativeOrder: index, nativePropertiesJson: JSON.stringify(e) }
        : { ...(e.nativeOrder === undefined ? {} : { nativeOrder: nativeOrder(e.nativeOrder) }),
          ...(e.nativePropertiesJson === undefined ? {} : { nativePropertiesJson: requiredText(e.nativePropertiesJson, 'nativePropertiesJson', 256_000) }) }),
      ...(native || e.args === undefined ? {} : { args: callArgs(e.args) }) };
  });
  return { nodes: nodes.sort((a, b) => compare(a.id, b.id)),
    edges: (native ? edges : [...new Map(edges.map(e => [JSON.stringify(e), e])).values()])
      .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b))) };
}
export function validateSnapshot(value: RepositorySnapshot): RepositorySnapshot {
  snapshotId(value.repoId, value.commitSHA);
  const timestamp = new Date(requiredText(value.commitTimestamp, 'commitTimestamp'));
  if (!Number.isFinite(timestamp.getTime())) throw new Error('Invalid commitTimestamp');
  return { repoId: value.repoId, commitSHA: value.commitSHA,
    commitTimestamp: timestamp.toISOString(), repositoryPath: requiredText(value.repositoryPath, 'repositoryPath', 4096),
    graphifyVersion: requiredText(value.graphifyVersion, 'graphifyVersion'),
    ...(value.extractMode === undefined ? {} : { extractMode: requiredText(value.extractMode, 'extractMode') }),
    ...(value.artifactHash === undefined ? {} : { artifactHash: artifactHash(value.artifactHash) }),
    ...(value.submodules === undefined ? {} : { submodules: validateSubmodules(value.submodules) }),
    ...(value.callArgsCapped === undefined ? {} : { callArgsCapped: capped(value.callArgsCapped) }),
    ...normalizeGraph(value) };
}
export function graphHash(snapshot: RepositorySnapshot): string {
  // Checkout location is deployment metadata, not part of graph identity.
  const { repositoryPath: _, ...content } = snapshot;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
