// src/map/index.ts
//
// `apix map validate`: load apix.yaml, validate it (structure + references),
// and, when valid, run the deterministic authority review. Invalid maps are
// reported as validation errors (exit 2); valid maps with blockers exit 1.

import * as path from 'path';
import { Finding, Severity, summarize, ScanSummary, SuppressedFinding } from '../scan/types';
import { applyAllowlist, readAllowlist } from '../scan/allowlist';
import { assignIds } from './findings';
import { reviewMap } from './review';
import { loadMap, ValidationError } from './parse';

export interface MapValidateResult {
  /** Version of this JSON shape; bump on breaking changes */
  schemaVersion: 1;
  command: 'map-validate';
  root: string;
  /** Repo-relative map path (apix.yaml) */
  map: string;
  /** The map file was found */
  found: boolean;
  /** The map parsed and validated cleanly */
  valid: boolean;
  /** Why the map is not acceptable (empty when valid) */
  errors: ValidationError[];
  /** Authority review findings (only when valid) that count */
  findings: Finding[];
  /** Findings accepted in apix.allowlist.json (APIX-74) */
  suppressed?: SuppressedFinding[];
  /** Map acceptances that match nothing any more: safe to remove */
  staleAllowlistEntries?: string[];
  summary: ScanSummary;
}

export interface ReviewOptions {
  /** Apply apix.allowlist.json (default true). apix accept reads the findings without it. */
  allowlist?: boolean;
}

export function validateMap(directory: string, options: ReviewOptions = {}): MapValidateResult {
  const loaded = loadMap(directory);
  const base = { schemaVersion: 1 as const, command: 'map-validate' as const, root: directory, map: loaded.rel, found: loaded.found };

  if (!loaded.map) {
    return { ...base, valid: false, errors: loaded.errors, findings: [], suppressed: [], staleAllowlistEntries: [], summary: summarize([]) };
  }

  const raw = reviewMap(loaded.map, loaded.lineOf);
  const all = assignIds(raw, loaded.lines, { kind: 'map' });
  if (options.allowlist === false) return { ...base, valid: true, errors: [], findings: all, suppressed: [], staleAllowlistEntries: [], summary: summarize(all) };
  const accepted = applyAllowlist(all, readAllowlist(path.resolve(directory)).entries, { kind: 'map' });
  return { ...base, valid: true, errors: [], findings: accepted.findings, suppressed: accepted.suppressed, staleAllowlistEntries: accepted.stale, summary: summarize(accepted.findings) };
}

/** Exit code: 0 ok, 1 blockers in a valid map, 2 invalid/missing map */
export function mapExitCode(result: MapValidateResult): 0 | 1 | 2 {
  if (!result.valid) return 2;
  return result.summary.blocker > 0 ? 1 : 0;
}

/** Highest severity present, for a one-line summary */
export function topSeverity(findings: Finding[]): Severity | null {
  if (findings.some(f => f.severity === 'blocker')) return 'blocker';
  if (findings.some(f => f.severity === 'warning')) return 'warning';
  if (findings.some(f => f.severity === 'info')) return 'info';
  return null;
}

export * from './schema';
export { loadMap, parseMap, findMapFile } from './parse';
export type { ValidationError, ParsedMap, LoadedMap } from './parse';
export { reviewMap } from './review';
export { assignIds } from './findings';
