// src/check/artifact.ts
//
// The byte-stable `apix check --write` artifact: a canonical JSON projection of
// the result with sorted keys, no wall-clock time and no absolute paths, so two
// runs against the same map and chain produce an identical file (good for diffs,
// review and anchoring).

import { CheckResult } from './index';

/** The stable subset written to disk (no root path, no timestamps) */
export interface CheckArtifact {
  schemaVersion: 1;
  command: 'check';
  map: string;
  network: string;
  findings: Array<{ id: string; rule: string; area: string; severity: string; title: string; message: string; fix: string; file?: string; line?: number }>;
  notOnNetwork: string[];
  summary: { blocker: number; warning: number; info: number };
}

export function toArtifact(result: CheckResult): CheckArtifact {
  return {
    schemaVersion: 1,
    command: 'check',
    map: result.map,
    network: result.network,
    findings: result.findings.map(f => ({
      id: f.id, rule: f.rule, area: f.area, severity: f.severity,
      title: f.title, message: f.message, fix: f.fix, file: f.file, line: f.line,
    })),
    notOnNetwork: [...result.notOnNetwork].sort(),
    summary: result.summary,
  };
}

/** Deterministic JSON: object keys sorted recursively, arrays kept in order */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + '\n';
}

/** The same deterministic JSON with no whitespace at all (for size-limited payloads such as HCS messages) */
export function canonicalJsonCompact(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
