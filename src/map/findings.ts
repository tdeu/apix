// src/map/findings.ts
//
// Gives map and check findings their stable ids, the same way `apix scan` does:
// id = hash(rule, file, the offending line of text), independent of the line
// number, so an edit elsewhere in apix.yaml keeps the id (and its allow-list
// entry). Shared by map review and `apix check`.

import { Finding, RawFinding } from '../scan/types';
import { fingerprint } from '../scan/allowlist';

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 } as const;

/**
 * Assign ids to raw findings and sort them deterministically. `lines` is the
 * map file split into lines (1-based access), used as the fingerprint's code.
 */
export function assignIds(raw: RawFinding[], lines: string[]): Finding[] {
  const seen = new Map<string, number>();
  const withIds = raw.map(finding => {
    const code = finding.line ? lines[finding.line - 1] : undefined;
    const base = fingerprint(finding, code, 1);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { ...finding, id: occurrence > 1 ? fingerprint(finding, code, occurrence) : base };
  });
  withIds.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.file ?? '').localeCompare(b.file ?? '') ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.id.localeCompare(b.id));
  return withIds;
}
