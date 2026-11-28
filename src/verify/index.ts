// src/verify/index.ts
//
// `apix verify`: run the three production checks — scan (repo), map validate,
// and chain check — in order, each always run, and reduce them to one verdict.
// No keys; the chain step is read-only public mirror-node GETs. A failing step
// never hides the others, and whatever cannot be read is a blocker, never a pass.

import { runScan } from '../scan';
import { ScanResult, Finding, ScanSummary } from '../scan/types';
import { validateMap, MapValidateResult } from '../map';
import { loadMap, findMapFile } from '../map/parse';
import { runCheck, CheckOutcome, toArtifact } from '../check';
import { ChainAdapter } from '../chain/adapter';
import { NetworkName } from '../map/schema';

const ZERO: ScanSummary = { blocker: 0, warning: 0, info: 0 };

/** The warning a project gets when it has no apix.yaml yet (not a blocker) */
export const NO_MAP_WARNING: Finding = {
  id: 'verify-no-map',
  rule: 'verify/no-production-map',
  area: 'authority',
  severity: 'warning',
  source: 'deterministic',
  title: 'No production map',
  message: "No production map: authority isn't verified. Run `npx --no-install apix map schema` and record who holds each key.",
  fix: 'Record who holds each key, role, token and contract in apix.yaml (run `npx --no-install apix map schema` for the format).',
};

export type MapStep =
  | { present: true; result: MapValidateResult }
  | { present: false; findings: Finding[]; summary: ScanSummary };

export type CheckStep =
  | { ran: true; outcome: CheckOutcome }
  | { ran: true; error: string }
  | { ran: false; skipped: string };

export interface VerifyVerdict {
  verified: boolean;
  blockers: { code: number; map: number; chain: number; total: number };
  warnings: number;
}

export interface VerifyResult {
  schemaVersion: 1;
  command: 'verify';
  root: string;
  network: NetworkName | null;
  scan: ScanResult;
  map: MapStep;
  check: CheckStep;
  summary: ScanSummary;
  verdict: VerifyVerdict;
}

export interface VerifyOptions {
  network?: NetworkName;
  history?: boolean;
  /** Injected for tests (recorded chain responses); the CLI uses the real mirror node */
  adapter?: ChainAdapter;
}

function mapSummary(step: MapStep): ScanSummary {
  return step.present ? step.result.summary : step.summary;
}

function chainSummary(step: CheckStep): ScanSummary {
  if (step.ran && 'error' in step) return { blocker: 1, warning: 0, info: 0 };
  if (step.ran && step.outcome.kind === 'checked') return step.outcome.result.summary;
  return ZERO;
}

export async function runVerify(dir: string, options: VerifyOptions = {}): Promise<VerifyResult> {
  // 1. Code: scan the repo (always).
  const scan = runScan(dir, { history: options.history });

  // 2. Map: validate + review when present; otherwise one warning (not a blocker).
  const located = findMapFile(dir);
  let map: MapStep;
  let mapValid = false;
  let networks: NetworkName[] = [];
  if (!located) {
    map = { present: false, findings: [NO_MAP_WARNING], summary: { blocker: 0, warning: 1, info: 0 } };
  } else {
    const result = validateMap(dir);
    map = { present: true, result };
    mapValid = result.valid;
    if (mapValid) networks = loadMap(dir).map?.networks ?? [];
  }

  // 3. Chain: only when the map is valid and declares the chosen network.
  const network: NetworkName | null = options.network ?? (mapValid ? networks[0] ?? null : null);
  let check: CheckStep;
  if (!located) check = { ran: false, skipped: 'no apix.yaml: there is nothing to compare with the chain' };
  else if (!mapValid) check = { ran: false, skipped: 'the map is invalid: fix it, then the chain can be checked' };
  else if (!network) check = { ran: false, skipped: 'no network chosen and the map declares none' };
  else if (!networks.includes(network)) check = { ran: false, skipped: `the map does not declare ${network}` };
  else {
    try {
      check = { ran: true, outcome: await runCheck(dir, network, options.adapter) };
    } catch (error) {
      check = { ran: true, error: (error as Error).message };
    }
  }

  const code = scan.summary;
  const mapS = mapSummary(map);
  const chainS = chainSummary(check);
  const summary: ScanSummary = {
    blocker: code.blocker + mapS.blocker + chainS.blocker,
    warning: code.warning + mapS.warning + chainS.warning,
    info: code.info + mapS.info + chainS.info,
  };
  const verdict: VerifyVerdict = {
    verified: summary.blocker === 0,
    blockers: { code: code.blocker, map: mapS.blocker, chain: chainS.blocker, total: summary.blocker },
    warnings: summary.warning,
  };

  return { schemaVersion: 1, command: 'verify', root: scan.root, network, scan, map, check, summary, verdict };
}

/** 0 no blockers (or warnings without strict), 1 blockers (or warnings with strict), 2 invalid map */
export function verifyExitCode(result: VerifyResult, strict = false): 0 | 1 | 2 {
  if (result.map.present && !result.map.result.valid) return 2;
  const { blocker, warning } = result.summary;
  return blocker > 0 || (strict && warning > 0) ? 1 : 0;
}

/** The --json object: { schemaVersion, command, network, steps, summary, verdict } */
export function verifyJson(result: VerifyResult): object {
  return {
    schemaVersion: 1,
    command: 'verify',
    network: result.network,
    steps: {
      scan: result.scan,
      map: result.map.present ? result.map.result : { present: false, findings: result.map.findings, summary: result.map.summary },
      check: result.check.ran
        ? 'error' in result.check
          ? { error: result.check.error }
          : result.check.outcome.kind === 'checked'
            ? result.check.outcome.result
            : result.check.outcome
        : { skipped: result.check.skipped },
    },
    summary: result.summary,
    verdict: result.verdict,
  };
}

const stable = (f: Finding) => ({ id: f.id, rule: f.rule, area: f.area, severity: f.severity, title: f.title, message: f.message, fix: f.fix, file: f.file, line: f.line });

/** The byte-stable --write artifact (no root path, no timestamps): the thing T3 anchors on HCS */
export function verifyArtifact(result: VerifyResult): object {
  const mapArtifact = result.map.present
    ? { valid: result.map.result.valid, errors: result.map.result.errors, findings: result.map.result.findings.map(stable), summary: result.map.result.summary }
    : { present: false, findings: result.map.findings.map(stable), summary: result.map.summary };
  const chainArtifact = !result.check.ran
    ? { skipped: result.check.skipped }
    : 'error' in result.check
      ? { error: result.check.error }
      : result.check.outcome.kind === 'checked'
        ? toArtifact(result.check.outcome.result)
        : { invalidMap: true };
  return {
    schemaVersion: 1,
    command: 'verify',
    network: result.network,
    steps: {
      code: { findings: result.scan.findings.map(stable), summary: result.scan.summary },
      map: mapArtifact,
      chain: chainArtifact,
    },
    summary: result.summary,
    verdict: result.verdict,
  };
}
