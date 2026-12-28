// src/scan/allowlist.ts
//
// Accepted findings live in a committed file at the repo root,
// apix.allowlist.json, never in inline comments: a reviewer (CODEOWNERS) has
// to approve every entry, so the agent that wrote a problem cannot also
// silence it.
//
// An acceptance covers exactly what was reviewed (APIX-74). `apix accept`
// pins an entry with a fingerprint of the code or value the finding points
// at, plus who accepted it and when. While the fingerprint matches, the
// finding is not counted. When the code or value changes, the acceptance
// expires: the finding comes back with "previously accepted on <date> by
// <who>". Entries without a fingerprint (written by hand, before apix accept)
// keep working by id, for `apix scan` only, as they always did.

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Finding, RawFinding, SuppressedFinding } from './types';

export const ALLOWLIST_PATH = 'apix.allowlist.json';

export interface AllowlistEntry {
  /** Finding id from `apix scan --json` (or map validate / check) */
  id: string;
  /** Repeated for humans reviewing the file; not used for matching */
  rule?: string;
  file?: string;
  /** Line when accepted: only used to pair an expired acceptance with its finding */
  line?: number;
  /** Why this is acceptable. Required: an entry without a reason is ignored. */
  reason: string;
  /** Hash of what was reviewed (apix accept). Absent on a legacy entry. */
  fingerprint?: string;
  /** Where the finding is: "scan:<rule>:<file>", "map:<rule>:<path>", "check:<network>:<rule>:<path>" */
  locator?: string;
  /** "Name <email>" from git, or --by */
  acceptedBy?: string;
  /** ISO 8601 */
  acceptedAt?: string;
}

export interface Allowlist {
  schemaVersion: 1;
  accepted: AllowlistEntry[];
}

/** Which findings an allow-list is applied to. Check entries are per network. */
export type AllowlistScope = { kind: 'scan' } | { kind: 'map' } | { kind: 'check'; network: string };

/** Rules whose findings cannot be accepted: a failed read is never accepted */
export function refusalFor(rule: string): string | null {
  if (/-unreadable$/.test(rule)) {
    return `${rule} reports something that could not be read from the chain. A failed read is never accepted: run the check again when the mirror node answers.`;
  }
  if (rule === 'apix/allowlist-invalid') return `${ALLOWLIST_PATH} itself cannot be read: fix its JSON first.`;
  return null;
}

export function readAllowlist(root: string): { entries: AllowlistEntry[]; error?: string } {
  const file = path.join(root, ALLOWLIST_PATH);
  if (!fs.existsSync(file)) return { entries: [] };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Allowlist;
    const byId = new Map<string, AllowlistEntry>();
    for (const entry of data.accepted ?? []) {
      if (typeof entry?.id === 'string' && typeof entry.reason === 'string' && entry.reason.trim()) {
        byId.set(entry.id, entry);
      }
    }
    return { entries: [...byId.values()] };
  } catch (error) {
    return { entries: [], error: `${ALLOWLIST_PATH} is not valid JSON: ${(error as Error).message}` };
  }
}

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();
const shortHash = (parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);

/**
 * id = hash(rule, file, offending code). The line number is left out so an
 * edit elsewhere in the file keeps the id; whitespace is normalised. When the
 * same code appears twice in a file, the second gets "#2".
 */
export function fingerprint(finding: RawFinding, codeLine: string | undefined, occurrence: number): string {
  const code = normalise(codeLine ?? finding.message);
  const hash = shortHash([finding.rule, finding.file ?? '', code]);
  return occurrence > 1 ? `${hash}#${occurrence}` : hash;
}

/** Deterministic JSON (sorted keys) of reviewed values */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) out[key] = sort((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value) ?? null);
}

/** The locator of a finding: where it is, independent of its content */
export function locatorOf(finding: RawFinding, scope: AllowlistScope): string {
  const where = finding.subject ?? finding.file ?? '';
  return scope.kind === 'check' ? `check:${scope.network}:${finding.rule}:${where}` : `${scope.kind}:${finding.rule}:${where}`;
}

/**
 * The review fingerprint: what the reviewer saw. The finding's own reviewed
 * values when it has them (map and chain values, commit hashes), else the
 * given code (the flagged line, or the whole file for route rules), else the
 * message. 16 hex, like the ids.
 */
export function reviewFingerprint(finding: RawFinding, locator: string, code: string | undefined): string {
  const content = finding.reviewed !== undefined ? canonical(finding.reviewed) : normalise(code ?? finding.message);
  return shortHash([locator, content]);
}

/** Drop the internal reviewed values and add id, fingerprint and locator */
export function identify(finding: RawFinding, id: string, scope: AllowlistScope, code: string | undefined): Finding {
  const rest: Omit<RawFinding, 'reviewed'> & { reviewed?: unknown } = { ...finding };
  delete rest.reviewed;
  const locator = locatorOf(finding, scope);
  return { ...rest, id, locator, fingerprint: reviewFingerprint(finding, locator, code) };
}

const isPinned = (entry: AllowlistEntry): boolean => typeof entry.fingerprint === 'string' && typeof entry.locator === 'string';

function inScope(entry: AllowlistEntry, scope: AllowlistScope): boolean {
  // Legacy entries only ever applied to `apix scan`: keep it that way
  if (!isPinned(entry)) return scope.kind === 'scan';
  if (scope.kind === 'check') return entry.locator!.startsWith(`check:${scope.network}:`);
  return entry.locator!.startsWith(`${scope.kind}:`);
}

export const dateOf = (iso: string | undefined): string => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : 'an unknown date');

const CHANGED: Record<AllowlistScope['kind'], string> = { scan: 'the code', map: 'the map', check: 'the map or the chain' };

export interface AllowlistOutcome {
  /** Findings that count, expired acceptances marked */
  findings: Finding[];
  suppressed: SuppressedFinding[];
  /** Entries in scope that match nothing (fixed): safe to remove */
  stale: string[];
  /** Legacy entries (no fingerprint) that matched */
  legacy: string[];
}

/**
 * Apply the allow-list to findings that have ids and fingerprints.
 * - same id and fingerprint: accepted;
 * - legacy entry (no fingerprint), same id: accepted, as before (scan only);
 * - pinned entry whose fingerprint no longer matches, with a finding at the
 *   same place (same id, else same locator, nearest line): expired, the
 *   finding counts and says so;
 * - otherwise the entry is stale.
 * `skip` leaves out entries for checks that did not run (neither applied nor stale).
 */
export function applyAllowlist(findings: Finding[], entries: AllowlistEntry[], scope: AllowlistScope, skip?: (entry: AllowlistEntry) => boolean): AllowlistOutcome {
  const relevant = entries.filter(entry => inScope(entry, scope) && !skip?.(entry));
  const byId = new Map(relevant.map(entry => [entry.id, entry]));
  const used = new Set<AllowlistEntry>();
  const suppressed: SuppressedFinding[] = [];
  const legacy: string[] = [];
  const counted: Finding[] = [];

  for (const finding of findings) {
    const entry = byId.get(finding.id);
    if (entry && !isPinned(entry)) {
      used.add(entry);
      legacy.push(entry.id);
      suppressed.push(suppressedBy(finding, entry, true));
    } else if (entry && entry.fingerprint === finding.fingerprint) {
      used.add(entry);
      suppressed.push(suppressedBy(finding, entry, false));
    } else {
      counted.push({ ...finding });
    }
  }

  const expire = (finding: Finding, entry: AllowlistEntry) => {
    used.add(entry);
    finding.expiredAcceptance = { id: entry.id, reason: entry.reason, acceptedBy: entry.acceptedBy, acceptedAt: entry.acceptedAt };
    finding.message = `${finding.message} Previously accepted on ${dateOf(entry.acceptedAt)} by ${entry.acceptedBy ?? 'an unknown reviewer'}: ${CHANGED[scope.kind]} changed since.`;
    finding.fix = `${finding.fix} If the new version is acceptable too, review it and run \`apix accept ${finding.id} --reason "..."\`.`;
  };
  const pending = relevant.filter(entry => isPinned(entry) && !used.has(entry));
  // Same id, different fingerprint (e.g. a route file changed around an unchanged line)
  for (const entry of pending) {
    const finding = counted.find(f => f.id === entry.id && !f.expiredAcceptance);
    if (finding) expire(finding, entry);
  }
  // Same place, new content: the flagged line or value itself changed
  for (const entry of pending.filter(e => !used.has(e))) {
    const candidates = counted.filter(f => !f.expiredAcceptance && f.locator === entry.locator && !byId.has(f.id));
    if (candidates.length === 0) continue;
    const distance = (f: Finding) => Math.abs((f.line ?? 0) - (entry.line ?? 0));
    expire(candidates.reduce((best, f) => (distance(f) < distance(best) ? f : best)), entry);
  }

  return {
    findings: counted,
    suppressed,
    stale: relevant.filter(entry => !used.has(entry)).map(entry => entry.id).sort(),
    legacy: legacy.sort(),
  };
}

function suppressedBy(finding: Finding, entry: AllowlistEntry, isLegacy: boolean): SuppressedFinding {
  return {
    id: finding.id, rule: finding.rule, severity: finding.severity, file: finding.file, line: finding.line,
    by: 'allowlist', reason: entry.reason, title: finding.title,
    ...(entry.acceptedBy ? { acceptedBy: entry.acceptedBy } : {}),
    ...(entry.acceptedAt ? { acceptedAt: entry.acceptedAt } : {}),
    ...(isLegacy ? { legacy: true } : {}),
  };
}

// --- how accepted blockers are reported (verify, PR comments) ---

export function acceptedBlockers(suppressed: SuppressedFinding[]): SuppressedFinding[] {
  return suppressed.filter(s => s.by === 'allowlist' && s.severity === 'blocker');
}

/** `<id>, "<reason>", by <who>, <date>` */
export function describeAcceptance(s: SuppressedFinding): string {
  const by = s.legacy ? 'legacy entry with no fingerprint (who and when not recorded)' : `by ${s.acceptedBy ?? 'an unknown reviewer'}, ${dateOf(s.acceptedAt)}`;
  return `${s.id}, "${s.reason ?? ''}", ${by}`;
}

/** "1 blocker accepted: <id>, ..." or "2 blockers accepted:" + one line each */
export function acceptedBlockerLines(blockers: SuppressedFinding[]): string[] {
  if (blockers.length === 0) return [];
  if (blockers.length === 1) return [`1 blocker accepted: ${describeAcceptance(blockers[0])}`];
  return [`${blockers.length} blockers accepted:`, ...blockers.map(b => `  - ${describeAcceptance(b)}`)];
}

export function legacyNotice(ids: string[]): string | null {
  if (ids.length === 0) return null;
  return `${ids.length} legacy acceptance${ids.length === 1 ? '' : 's'}, no fingerprint: run apix accept again to pin ${ids.length === 1 ? 'it' : 'them'} (${ids.join(', ')}).`;
}

/** What the allow-list did, for the map and check reports (plain text) */
export function acceptanceFooter(suppressed: SuppressedFinding[] = [], stale: string[] = []): string[] {
  const out: string[] = [];
  const accepted = suppressed.filter(s => s.by === 'allowlist').length;
  if (accepted) out.push(`Not counted: ${accepted} accepted in ${ALLOWLIST_PATH}.`);
  out.push(...acceptedBlockerLines(acceptedBlockers(suppressed)));
  if (stale.length) out.push(`${stale.length} allow-list entr${stale.length === 1 ? 'y matches' : 'ies match'} nothing any more and can be removed.`);
  return out;
}
