// src/metrics/report.ts
//
// Collects every source into one report (written as JSON) and renders the
// short Markdown table for the program. A source that was not measured shows
// "not measured" and the reason, never a number.

import { FetchLike, MirrorClient } from '../adapters/hedera/mirror';
import { NetworkName } from '../map/schema';
import { Adoption, GitHubClient, Retention, fetchAdoption, fetchRetention } from './github';
import { NpmDownloads, fetchNpmDownloads } from './npm';
import { NetworkProofs, ProjectProofs, consensusDate, fetchNetworkProofs, summariseValue, summariseVerified } from './proofs';
import { TEAM_OWNERS } from './own';
import { Source, SourceStatus, failed, hasData } from './types';

export interface MetricsReport {
  generatedAt: string;
  since: string;
  networks: NetworkName[];
  sources: {
    installs: Source<NpmDownloads>;
    adoption: Source<Adoption>;
    retention: Source<Retention>;
    proofs: Record<string, Source<NetworkProofs>>;
  };
}

export interface CollectOptions {
  since: string;
  now: Date;
  networks: NetworkName[];
  /** null: no GitHub token, so the GitHub sources are not measured */
  github: GitHubClient | null;
  /** Why there is no token, shown as the reason */
  noTokenReason?: string;
  fetchImpl: FetchLike;
  mirrorFor: (network: NetworkName) => MirrorClient;
}

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function collectMetrics(o: CollectOptions): Promise<MetricsReport> {
  const installs = await fetchNpmDownloads(o.fetchImpl, o.since, isoDay(o.now));

  let adoption: Source<Adoption>;
  let retention: Source<Retention>;
  if (!o.github) {
    const reason = o.noTokenReason ?? 'no GitHub token: set GITHUB_TOKEN or run `gh auth login`';
    adoption = failed(reason);
    retention = failed(reason);
  } else {
    adoption = await fetchAdoption(o.github);
    retention = hasData(adoption)
      ? await fetchRetention(o.github, adoption.data, o.now)
      : failed('depends on adoption, which was not measured');
  }

  const proofs: Record<string, Source<NetworkProofs>> = {};
  for (const network of o.networks) proofs[network] = await fetchNetworkProofs(o.mirrorFor(network), network);

  return { generatedAt: o.now.toISOString(), since: o.since, networks: o.networks, sources: { installs, adoption, retention, proofs } };
}

// ---------------------------------------------------------------- Markdown

function statusText(s: SourceStatus): string {
  if (s.status === 'measured') return 'measured';
  return `${s.status === 'partial' ? 'partial' : '**not measured**'}: ${s.reason}`;
}

const NOT_MEASURED = 'not measured';
const fmt = (n: number) => n.toLocaleString('en-US');

/** Proof projects across measured networks (partial included) */
function allProjects(report: MetricsReport): ProjectProofs[] {
  return Object.values(report.sources.proofs).flatMap(s => (hasData(s) ? s.data.projects : []));
}

/** The combined status of the proof networks: not measured only if no network was */
function proofsStatus(report: MetricsReport): SourceStatus {
  const entries = Object.entries(report.sources.proofs);
  const missing = entries.filter(([, s]) => s.status !== 'measured');
  if (missing.length === 0) return { status: 'measured' };
  const reasons = missing.map(([n, s]) => `${n}: ${s.status === 'measured' ? '' : s.reason}`).join('; ');
  return missing.length === entries.length && missing.every(([, s]) => s.status === 'not-measured')
    ? { status: 'not-measured', reason: reasons }
    : { status: 'partial', reason: reasons };
}

const activeText = (a: boolean | 'pending' | undefined) => (a === undefined ? '-' : a === 'pending' ? 'too early' : a ? 'yes' : 'no');

export function renderMarkdown(report: MetricsReport): string {
  const { installs, adoption, retention } = report.sources;
  const since = new Date(`${report.since}T00:00:00Z`);
  const proofStatus = proofsStatus(report);
  const projects = allProjects(report);
  const proofsMeasured = proofStatus.status !== 'not-measured';
  const nets = report.networks.join(', ');

  const rows: string[][] = [];
  rows.push([
    'Installs',
    hasData(installs) ? `${fmt(installs.data.total)} npm downloads (${installs.data.start} to ${installs.data.end}, ${installs.data.activeDays} days with downloads)` : NOT_MEASURED,
    statusText(installs),
  ]);
  rows.push([
    'Adoption',
    hasData(adoption) ? `${adoption.data.external.length} external public repo(s) with the APIX Action in a workflow` : NOT_MEASURED,
    statusText(adoption),
  ]);
  if (proofsMeasured) {
    const v = summariseVerified(projects, since);
    rows.push(['Verified', `${v.withProof} external project(s) with a proof on ${nets} (latest: ${v.pass} pass, ${v.fail} fail; ${v.newSince} new since ${report.since})`, statusText(proofStatus)]);
    const val = summariseValue(projects);
    rows.push(['Value', val.projects ? `${val.firstBlockers} blocker(s) in first proofs, ${val.latestBlockers} in latest (${val.projects} external project(s) with 2+ proofs)` : 'no external project with 2+ proofs', statusText(proofStatus)]);
  } else {
    rows.push(['Verified', NOT_MEASURED, statusText(proofStatus)]);
    rows.push(['Value', NOT_MEASURED, statusText(proofStatus)]);
  }
  if (hasData(retention)) {
    const ext = retention.data.repos.filter(r => !r.team && r.active);
    rows.push([
      'Retention',
      ext.length
        ? retention.data.external.map(w => `${w.weeks} wk: ${w.active} of ${w.active + w.inactive} active${w.pending ? ` (${w.pending} too early)` : ''}`).join('; ')
        : 'no external adopting repo to follow',
      statusText(retention),
    ]);
  } else {
    rows.push(['Retention', NOT_MEASURED, statusText(retention)]);
  }

  const out: string[] = [];
  out.push(`# APIX adoption metrics, ${isoDay(new Date(report.generatedAt))}`);
  out.push('');
  out.push(`From public signals only (APIX collects no telemetry). Window for installs: since ${report.since}. Adoption, Verified, Value and Retention are all-time. External counts exclude the APIX team (repos under ${TEAM_OWNERS.join('/, ')}/ and forks of them; proofs paid by the APIX operator account).`);
  out.push('');
  out.push('| Metric | Value | Source status |');
  out.push('| --- | --- | --- |');
  for (const r of rows) out.push(`| ${r.map(c => c.replace(/\|/g, '\\|')).join(' | ')} |`);

  // APIX team, listed separately
  out.push('');
  out.push('## APIX team (not counted above)');
  out.push('');
  const teamRepos = hasData(adoption) ? adoption.data.team : [];
  const teamProjects = projects.filter(p => p.team);
  if (!teamRepos.length && !teamProjects.length) out.push('Nothing found.');
  for (const r of teamRepos) out.push(`- repo ${r.repo}: ${r.workflows.join(', ')}${r.fork ? ` (fork of ${r.forkOf ?? 'unknown'})` : ''}`);
  for (const p of teamProjects) out.push(`- ${projectLine(p)}`);

  // External detail, when there is any
  const extProjects = projects.filter(p => !p.team);
  const extRepos = hasData(adoption) ? adoption.data.external : [];
  if (extRepos.length || extProjects.length) {
    out.push('');
    out.push('## External detail');
    out.push('');
    for (const r of extRepos) {
      const ret = hasData(retention) ? retention.data.repos.filter(x => x.repo === r.repo) : [];
      const retText = ret.map(x => (x.error ? `runs not read: ${x.error}` : `first run ${x.firstRun?.slice(0, 10)}, latest ${x.latestRun?.slice(0, 10)}, active 2/4/8 wk: ${activeText(x.active?.w2)}/${activeText(x.active?.w4)}/${activeText(x.active?.w8)}`)).join('; ');
      out.push(`- repo ${r.repo}: ${r.workflows.join(', ')}${retText ? `. ${retText}` : ''}`);
    }
    for (const p of extProjects) out.push(`- ${projectLine(p)}`);
  }

  out.push('');
  out.push('Sources: npm downloads API; GitHub code search (`' + (hasData(adoption) ? adoption.data.query : '"uses: tdeu/apix" path:.github/workflows') + '`) and Actions runs; APIX registry on the mirror node (' +
    Object.entries(report.sources.proofs).map(([n, s]) => `${n}: ${hasData(s) ? s.data.registryId : 'none'}`).join(', ') + '). Raw data: the JSON file next to this one.');
  out.push('');
  return out.join('\n');
}

function projectLine(p: ProjectProofs): string {
  const head = `project "${p.project}" (${p.network}, topic ${p.topicId}${p.repo ? `, ${p.repo}` : ''})`;
  if (p.error) return `${head}: not read (${p.error})`;
  if (!p.latest || !p.first) return `${head}: registered, no valid proof yet`;
  const date = (t: string) => isoDay(consensusDate(t));
  return `${head}: ${p.validProofs} proof(s); latest ${p.latest.result} on ${date(p.latest.consensusTimestamp)}; blockers ${p.first.blockers} in the first, ${p.latest.blockers} in the latest`;
}
