// src/scan/allowlist.ts
//
// Accepted findings live in a committed file at the repo root,
// apix.allowlist.json, never in inline comments: a reviewer (CODEOWNERS) has
// to approve every entry, so the agent that wrote a problem cannot also
// silence it.

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { RawFinding } from './types';

export const ALLOWLIST_PATH = 'apix.allowlist.json';

export interface AllowlistEntry {
  /** Finding id from `apix scan --json` */
  id: string;
  /** Repeated for humans reviewing the file; not used for matching */
  rule?: string;
  file?: string;
  /** Why this is acceptable. Required: an entry without a reason is ignored. */
  reason: string;
}

export interface Allowlist {
  schemaVersion: 1;
  accepted: AllowlistEntry[];
}

export function readAllowlist(root: string): { entries: Map<string, AllowlistEntry>; error?: string } {
  const file = path.join(root, ALLOWLIST_PATH);
  if (!fs.existsSync(file)) return { entries: new Map() };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Allowlist;
    const entries = new Map<string, AllowlistEntry>();
    for (const entry of data.accepted ?? []) {
      if (typeof entry?.id === 'string' && typeof entry.reason === 'string' && entry.reason.trim()) {
        entries.set(entry.id, entry);
      }
    }
    return { entries };
  } catch (error) {
    return { entries: new Map(), error: `${ALLOWLIST_PATH} is not valid JSON: ${(error as Error).message}` };
  }
}

/**
 * id = hash(rule, file, offending code). The line number is left out so an
 * edit elsewhere in the file keeps the id; whitespace is normalised. When the
 * same code appears twice in a file, the second gets "#2".
 */
export function fingerprint(finding: RawFinding, codeLine: string | undefined, occurrence: number): string {
  const code = (codeLine ?? finding.message).replace(/\s+/g, ' ').trim();
  const hash = createHash('sha256').update([finding.rule, finding.file ?? '', code].join('\u0000')).digest('hex').slice(0, 16);
  return occurrence > 1 ? `${hash}#${occurrence}` : hash;
}
