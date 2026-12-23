// src/metrics/proofs.ts
//
// Verified and Value, from the APIX proof registry on the mirror node:
// - verified: each registered project's latest valid proof, pass or fail;
// - value: blockers in a project's first valid proof vs its latest one.
// Reads with MirrorClient and src/attest/read.ts (public GETs, no keys).

import { MirrorClient } from '../adapters/hedera/mirror';
import { listProofs, listRegistry } from '../attest/read';
import { ProofMessage } from '../attest/format';
import { registryFor } from '../attest/registry';
import { NetworkName } from '../map/schema';
import { isTeamAccount, isTeamRepo } from './own';
import { Source, failed } from './types';

export function proofBlockers(summary: ProofMessage['summary']): number {
  return summary.scan.blocker + summary.map.blocker + Object.values(summary.check).reduce((n, c) => n + (c?.blocker ?? 0), 0);
}

export interface ProofPoint { sequence: number; consensusTimestamp: string; commit: string; result: 'pass' | 'fail'; blockers: number }

export interface ProjectProofs {
  network: NetworkName;
  project: string;
  topicId: string;
  /** The account that paid for the registry entry */
  registeredBy: string;
  repo?: string;
  team: boolean;
  /** Reader flags on the registry entry / topic (e.g. no submit key) */
  flags: string[];
  validProofs: number;
  invalidMessages: number;
  first?: ProofPoint;
  latest?: ProofPoint;
  /** Set when this project's topic could not be read */
  error?: string;
}

export interface NetworkProofs {
  network: NetworkName;
  registryId: string;
  /** Registry messages that are not valid APIX entries */
  invalidEntries: number;
  truncated: boolean;
  projects: ProjectProofs[];
}

const toPoint = (p: { sequence: number; consensusTimestamp: string; value: ProofMessage }): ProofPoint => ({
  sequence: p.sequence,
  consensusTimestamp: p.consensusTimestamp,
  commit: p.value.commit,
  result: p.value.result,
  blockers: proofBlockers(p.value.summary),
});

export async function fetchNetworkProofs(mirror: MirrorClient, network: NetworkName): Promise<Source<NetworkProofs>> {
  const registryId = registryFor(network);
  if (!registryId) return failed(`no APIX proof registry on ${network}`);
  let registry;
  try {
    registry = await listRegistry(mirror, registryId);
  } catch (error) {
    return failed(`registry ${registryId} on ${network}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const projects: ProjectProofs[] = [];
  const seen = new Set<string>();
  for (const entry of registry.entries) {
    if (!entry.valid || seen.has(entry.topicId)) continue;
    seen.add(entry.topicId);
    const base: ProjectProofs = {
      network, project: entry.project, topicId: entry.topicId, registeredBy: entry.payer,
      team: isTeamAccount(entry.payer), flags: entry.flags, validProofs: 0, invalidMessages: 0,
    };
    try {
      const list = await listProofs(mirror, entry.topicId);
      const valid = list.proofs.flatMap(p => (p.parsed.valid ? [{ sequence: p.sequence, consensusTimestamp: p.consensusTimestamp, value: p.parsed.value }] : []));
      const repo = valid.map(p => p.value.repo).filter((r): r is string => !!r).pop();
      projects.push({
        ...base,
        repo,
        team: base.team || isTeamRepo(repo),
        validProofs: valid.length,
        invalidMessages: list.proofs.length - valid.length,
        ...(valid.length ? { first: toPoint(valid[0]), latest: toPoint(valid[valid.length - 1]) } : {}),
      });
    } catch (error) {
      projects.push({ ...base, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const data: NetworkProofs = {
    network, registryId, invalidEntries: registry.entries.filter(e => !e.valid).length, truncated: registry.truncated, projects,
  };
  const errors = projects.filter(p => p.error);
  if (errors.length > 0 && errors.length === projects.length) return { status: 'not-measured', reason: `no project topic could be read (${errors[0].error})`, data };
  if (errors.length > 0 || registry.truncated) {
    return { status: 'partial', reason: [errors.length ? `${errors.length} of ${projects.length} project topic(s) could not be read` : '', registry.truncated ? 'the registry was truncated' : ''].filter(Boolean).join('; '), data };
  }
  return { status: 'measured', data };
}

export interface VerifiedSummary { projects: number; withProof: number; pass: number; fail: number; newSince: number }
export interface ValueSummary { projects: number; firstBlockers: number; latestBlockers: number; fixed: number }

/** External projects only. `since`: projects whose first proof is on or after it. */
export function summariseVerified(projects: ProjectProofs[], since: Date): VerifiedSummary {
  const ext = projects.filter(p => !p.team && !p.error);
  const withProof = ext.filter(p => p.latest);
  return {
    projects: ext.length,
    withProof: withProof.length,
    pass: withProof.filter(p => p.latest?.result === 'pass').length,
    fail: withProof.filter(p => p.latest?.result === 'fail').length,
    newSince: withProof.filter(p => consensusDate(p.first!.consensusTimestamp) >= since).length,
  };
}

/** Value: projects with at least two valid proofs, blockers first vs latest */
export function summariseValue(projects: ProjectProofs[], team = false): ValueSummary {
  const rows = projects.filter(p => p.team === team && !p.error && p.first && p.latest && p.validProofs >= 2);
  const firstBlockers = rows.reduce((n, p) => n + p.first!.blockers, 0);
  const latestBlockers = rows.reduce((n, p) => n + p.latest!.blockers, 0);
  return { projects: rows.length, firstBlockers, latestBlockers, fixed: rows.reduce((n, p) => n + Math.max(0, p.first!.blockers - p.latest!.blockers), 0) };
}

/** "1798022284.518205818" -> Date */
export function consensusDate(timestamp: string): Date {
  return new Date(Math.floor(Number(timestamp) * 1000));
}
