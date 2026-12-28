// src/action/comment.ts
//
// The pull-request side of the APIX GitHub Action: renders `apix scan`
// results as one sticky comment (found by a hidden marker and updated in
// place), so a PR never collects a stack of bot comments.
//
//   node dist/action/comment.js <result.json>
//
// Needs GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_EVENT_PATH (set by Actions).
// Outside a pull request, or without write access (forks), it prints the
// comment to the job log instead of failing the job.

import * as fs from 'fs';
import { ScanResult, Finding, SuppressedFinding } from '../scan/types';
import { ALLOWLIST_PATH, acceptedBlockers, acceptedBlockerLines, legacyNotice } from '../scan/allowlist';

export const MARKER = '<!-- apix-scan -->';
const MAX_ROWS = 25;

export const ICON = { blocker: '🔴', warning: '🟡', info: '🔵' } as const;

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** The accepted blockers, for review in the PR: "**1 blocker accepted:** ..." */
export function acceptedSection(blockers: SuppressedFinding[]): string[] {
  const lines = acceptedBlockerLines(blockers).map(escapeCell);
  if (lines.length === 0) return [];
  return lines.length === 1
    ? [`⚠️ **${lines[0].replace(/:/, ':**')}`]
    : [`⚠️ **${lines[0]}**`, ...lines.slice(1).map(l => l.replace(/^\s*- /, '- '))];
}

/** Where to accept a finding (shared footer text) */
export const ACCEPT_HINT = `To accept a reviewed blocker, run \`apix accept <id> --reason "..."\` and commit \`${ALLOWLIST_PATH}\` in a reviewed PR; the acceptance expires when the code changes. \`apix-ignore\` comments only silence warnings.`;

function where(f: Finding): string {
  if (!f.file) return 'repository';
  return `\`${f.file}${f.line ? `:${f.line}` : ''}\``;
}

/** A Markdown table of findings (shared by the scan comment and the combined CI comment) */
export function findingsTable(findings: Finding[], max = MAX_ROWS): string[] {
  if (findings.length === 0) return [];
  const lines = ['| | Problem | Where | Fix |', '|---|---|---|---|'];
  for (const f of findings.slice(0, max)) {
    lines.push(`| ${ICON[f.severity]} | ${escapeCell(f.title)} | ${where(f)} | ${escapeCell(f.fix)} |`);
  }
  if (findings.length > max) lines.push('', `…and ${findings.length - max} more in the job log.`);
  return lines;
}

export function renderComment(result: ScanResult): string {
  const { blocker, warning, info } = result.summary;
  const c = result.coverage;
  const lines: string[] = [MARKER, '### APIX scan', ''];

  if (blocker) lines.push(`**${blocker} blocker${blocker === 1 ? '' : 's'}** must be fixed before merging${warning ? `, plus ${warning} warning${warning === 1 ? '' : 's'}` : ''}.`);
  else if (warning || info) lines.push(`No blockers. ${warning} warning${warning === 1 ? '' : 's'}${info ? `, ${info} info` : ''}.`);
  else lines.push('No leaked keys or known Hedera mistakes in the files scanned. ✅');

  const partial = c.truncated || c.skipped.length > 0;
  lines.push('', `<sub>Scanned ${c.filesScanned} of ${c.filesFound} files${result.gitHistoryChecked ? (result.gitHistoryShallow ? ' and recent git history (shallow checkout: use `fetch-depth: 0` for all of it)' : ' and git history') : ''}${partial ? ' · **partial scan**, see `coverage.skipped` in the job log' : ''}.</sub>`);

  if (result.findings.length) lines.push('', ...findingsTable(result.findings));

  const blockers = acceptedBlockers(result.suppressed);
  if (blockers.length) lines.push('', ...acceptedSection(blockers));
  const legacy = legacyNotice(result.legacyAllowlistEntries ?? []);
  if (legacy) lines.push('', `<sub>${escapeCell(legacy)}</sub>`);

  const accepted = result.suppressed.filter(s => s.by === 'allowlist').length;
  const footer: string[] = [];
  if (accepted) footer.push(`${accepted} accepted in \`${ALLOWLIST_PATH}\``);
  if (result.staleAllowlistEntries.length) footer.push(`${result.staleAllowlistEntries.length} stale allow-list entr${result.staleAllowlistEntries.length === 1 ? 'y' : 'ies'}`);
  lines.push('', `<sub>${footer.length ? `${footer.join(' · ')} · ` : ''}${ACCEPT_HINT}</sub>`);
  return lines.join('\n');
}

async function github(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'apix-action',
      ...(init.headers ?? {}),
    },
  });
}

export async function upsertComment(body: string, marker: string = MARKER): Promise<'created' | 'updated' | 'skipped'> {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!process.env.GITHUB_TOKEN || !repo || !eventPath) return 'skipped';
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const number = event.pull_request?.number;
  if (!number) return 'skipped';

  const list = await github(`/repos/${repo}/issues/${number}/comments?per_page=100`);
  if (!list.ok) return 'skipped';
  const existing = ((await list.json()) as Array<{ id: number; body?: string }>).find(c => c.body?.includes(marker));
  const response = existing
    ? await github(`/repos/${repo}/issues/comments/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ body }) })
    : await github(`/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
  if (!response.ok) return 'skipped';
  return existing ? 'updated' : 'created';
}

async function main(): Promise<void> {
  const file = process.argv[2];
  const result = JSON.parse(fs.readFileSync(file, 'utf8')) as ScanResult;
  if (!('findings' in result)) {
    console.log(`APIX scan did not run: ${(result as { error?: string }).error ?? 'unknown error'}`);
    return;
  }
  const body = renderComment(result);
  const outcome = await upsertComment(body).catch(() => 'skipped' as const);
  if (outcome === 'skipped') {
    console.log('Could not post the PR comment (not a pull request, or no write access, e.g. a fork). Here it is:\n');
    console.log(body);
  } else {
    console.log(`APIX comment ${outcome}.`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body.replace(MARKER, '') + '\n');
}

if (require.main === module) {
  main().catch(error => {
    // Reporting must never hide the scan's own verdict; the gate is the scan's exit code
    console.log(`APIX comment failed: ${(error as Error).message}`);
  });
}
