// src/scan/rules/packages.ts
//
// APIX-84: Hedera-looking dependencies that APIX does not know. LLMs invent
// package names (about 20% of recommended packages in USENIX Security 2025
// research), often the same ones across runs, so others publish under them.
// An agent adding "hedera-sdk-js" or "@hedera/sdk" would install whatever is
// published there. The rule only reads package.json and the local list in
// ../known-packages: no network at scan time.

import * as fs from 'fs';
import * as path from 'path';
import { RawFinding as Finding } from '../types';
import { ProjectFacts } from '../files';
import {
  HEDERA_LOOKING,
  MOVED_HEDERA_PACKAGES,
  SUGGESTED_HEDERA_PACKAGES,
  isKnownHederaPackage,
} from '../known-packages';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
// Not installed from the registry: a monorepo package or a local folder
const LOCAL_SPEC = /^(?:workspace|file|link|portal):/;
const DEFAULT_FIX = 'Use @hiero-ledger/sdk or @hashgraph/sdk.';

/** "npm:@scope/name@^1.0.0" → "@scope/name": the package an alias really installs */
function aliasTarget(spec: string): string | null {
  if (!spec.startsWith('npm:')) return null;
  const rest = spec.slice(4);
  const at = rest.indexOf('@', 1);
  return at === -1 ? rest : rest.slice(0, at);
}

function bareName(name: string): string {
  const lower = name.toLowerCase();
  return lower.startsWith('@') ? lower.slice(lower.indexOf('/') + 1) : lower;
}

/** The known package a lookalike most likely meant: same name, or one is the other plus a prefix/suffix */
export function closestKnownPackage(name: string): string | null {
  const candidate = bareName(name);
  for (const known of SUGGESTED_HEDERA_PACKAGES) {
    const bare = bareName(known);
    if (
      candidate === bare ||
      candidate.startsWith(`${bare}-`) || candidate.endsWith(`-${bare}`) ||
      (candidate.length >= 6 && (bare.startsWith(`${candidate}-`) || bare.endsWith(`-${candidate}`)))
    ) {
      return known;
    }
  }
  return null;
}

function lineOf(lines: string[], name: string): { line?: number; evidence?: string } {
  const key = `"${name}"`;
  const index = lines.findIndex(l => l.trimStart().startsWith(key) && /^\s*:/.test(l.trimStart().slice(key.length)));
  return index === -1 ? {} : { line: index + 1, evidence: lines[index].trim() };
}

export function packageRules(facts: ProjectFacts): Finding[] {
  const file = 'package.json';
  let text: string;
  let pkg: Record<string, unknown>;
  try {
    text = fs.readFileSync(path.join(facts.root, file), 'utf8');
    pkg = JSON.parse(text);
  } catch {
    return []; // no package.json, or not valid JSON: nothing to check here
  }
  const lines = text.split(/\r?\n/);
  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [declared, rawSpec] of Object.entries(deps as Record<string, unknown>)) {
      const spec = typeof rawSpec === 'string' ? rawSpec.trim() : '';
      if (LOCAL_SPEC.test(spec)) continue;
      const name = aliasTarget(spec) ?? declared;
      if (!HEDERA_LOOKING.test(name) || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const where = lineOf(lines, declared);

      const moved = MOVED_HEDERA_PACKAGES[name.toLowerCase()];
      if (moved) {
        findings.push({
          rule: 'hedera/moved-hedera-package',
          area: 'hedera',
          severity: 'info',
          source: 'deterministic',
          title: 'Hedera package moved to a new name',
          message: `${name} is a real Hedera package but it has moved: ${moved.note}`,
          fix: `Replace ${name} with ${moved.to}.`,
          file,
          ...where,
        });
        continue;
      }
      if (isKnownHederaPackage(name)) continue;

      const closest = closestKnownPackage(name);
      findings.push({
        rule: 'hedera/unknown-hedera-package',
        area: 'hedera',
        severity: 'warning',
        source: 'deterministic',
        title: 'Unknown Hedera-looking package',
        message: `${name} looks like a Hedera package but isn't on APIX's list of known Hedera packages. Check it on npmjs.com before installing: AI agents sometimes invent package names that others then publish.`,
        fix: closest ? `Did you mean ${closest}?` : DEFAULT_FIX,
        file,
        ...where,
      });
    }
  }
  return findings;
}
