// src/metrics/github.ts
//
// Adoption and retention from GitHub (public repositories only):
// - adoption: code search for workflow files that use the APIX Action
//   (`uses: tdeu/apix`);
// - retention: for each adopting repository, the first and latest run of the
//   workflow that uses APIX (Actions API), and whether it was still running
//   2, 4 and 8 weeks after the first run.
// Code search is rate limited per minute: a 403/429 with a rate-limit reset is
// waited out and retried; a wait longer than maxWaitMs stops the source with
// the reason. The token is sent in a header and never logged.

import { FetchResponse } from '../adapters/hedera/mirror';
import { isTeamRepo } from './own';
import { Source, failed } from './types';

export const GITHUB_API = 'https://api.github.com';
/** The code search query for workflow files that use the APIX Action */
export const ADOPTION_QUERY = '"uses: tdeu/apix" path:.github/workflows';

export type GitHubResponse = FetchResponse & { headers?: { get(name: string): string | null } };
export type GitHubFetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<GitHubResponse>;

export interface GitHubOptions {
  token: string;
  fetchImpl?: GitHubFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Longest single rate-limit wait we accept (default 90 s: the search limit resets every minute) */
  maxWaitMs?: number;
  /** Attempts per request (default 4) */
  maxAttempts?: number;
}

export class GitHubError extends Error {}

const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class GitHubClient {
  private readonly token: string;
  private readonly fetchImpl: GitHubFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxWaitMs: number;
  private readonly maxAttempts: number;

  constructor(options: GitHubOptions) {
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as Promise<GitHubResponse>);
    this.sleep = options.sleep ?? realSleep;
    this.now = options.now ?? Date.now;
    this.maxWaitMs = options.maxWaitMs ?? 90_000;
    this.maxAttempts = options.maxAttempts ?? 4;
  }

  /** How long to wait before retrying a rate-limited response, or null if it is not a rate limit */
  private rateLimitWait(response: GitHubResponse): number | null {
    const header = (name: string) => response.headers?.get(name) ?? null;
    const retryAfter = header('retry-after');
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    if (header('x-ratelimit-remaining') === '0') {
      const reset = Number(header('x-ratelimit-reset'));
      return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - this.now()) + 1000 : 60_000;
    }
    return response.status === 429 ? 60_000 : null;
  }

  /** GET a GitHub API path (or full URL). Throws GitHubError with an actionable message. */
  async get<T>(pathOrUrl: string): Promise<T> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GITHUB_API}${pathOrUrl}`;
    let lastReason = 'unknown error';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let response: GitHubResponse;
      try {
        response = await this.fetchImpl(url, {
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${this.token}`,
            'x-github-api-version': '2022-11-28',
            'user-agent': 'apix-metrics',
          },
        });
      } catch (error) {
        lastReason = `network error: ${error instanceof Error ? error.message : String(error)}`;
        await this.sleep(1000 * attempt);
        continue;
      }
      if (response.ok) return (await response.json()) as T;
      if (response.status === 401) throw new GitHubError('GitHub rejected the token (HTTP 401): set a valid GITHUB_TOKEN or run `gh auth login`.');
      if (response.status === 403 || response.status === 429) {
        const wait = this.rateLimitWait(response);
        if (wait === null) throw new GitHubError(`GitHub refused ${shortPath(url)} (HTTP ${response.status}): the token may lack access.`);
        if (wait > this.maxWaitMs) {
          throw new GitHubError(`GitHub rate limit: the next request is allowed in ${Math.ceil(wait / 60000)} min, longer than the ${Math.round(this.maxWaitMs / 1000)} s this script waits. Run it again later.`);
        }
        lastReason = `rate limited (HTTP ${response.status})`;
        await this.sleep(wait);
        continue;
      }
      if (response.status === 404) throw new GitHubError(`${shortPath(url)}: not found (HTTP 404)`);
      if (response.status >= 500) {
        lastReason = `HTTP ${response.status}`;
        await this.sleep(1000 * attempt);
        continue;
      }
      throw new GitHubError(`${shortPath(url)}: HTTP ${response.status}`);
    }
    throw new GitHubError(`${shortPath(url)}: ${lastReason} after ${this.maxAttempts} attempts. Run it again later.`);
  }
}

function shortPath(url: string): string {
  return url.replace(GITHUB_API, '').replace(/\?.*$/, '');
}

// ---------------------------------------------------------------- adoption

export interface AdoptingRepo {
  repo: string;
  url: string;
  /** Workflow files that use the APIX Action */
  workflows: string[];
  fork: boolean;
  /** For a fork: the repository it was forked from, when known */
  forkOf?: string;
  team: boolean;
}

export interface Adoption {
  query: string;
  /** GitHub's total, as reported (code search caps results at 1,000) */
  totalCount: number;
  incompleteResults: boolean;
  external: AdoptingRepo[];
  team: AdoptingRepo[];
}

interface SearchItem {
  path: string;
  repository: { full_name: string; fork: boolean; private?: boolean; html_url: string; owner: { login: string } };
}
interface SearchPage { total_count: number; incomplete_results: boolean; items: SearchItem[] }

/** Group code search items by repository; private repos are dropped (public only) */
export function reposFromSearch(pages: SearchPage[]): AdoptingRepo[] {
  const byRepo = new Map<string, AdoptingRepo>();
  for (const page of pages) {
    for (const item of page.items ?? []) {
      const r = item.repository;
      if (!r || r.private) continue;
      const existing = byRepo.get(r.full_name);
      if (existing) {
        if (!existing.workflows.includes(item.path)) existing.workflows.push(item.path);
        continue;
      }
      byRepo.set(r.full_name, { repo: r.full_name, url: r.html_url, workflows: [item.path], fork: r.fork === true, team: isTeamRepo(r.full_name) });
    }
  }
  return [...byRepo.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Split into external and team; a fork of one of our repos counts as team */
export function splitAdoption(repos: AdoptingRepo[], totalCount: number, incompleteResults: boolean): Adoption {
  const isTeam = (r: AdoptingRepo) => r.team || (r.fork && isTeamRepo(r.forkOf));
  return {
    query: ADOPTION_QUERY,
    totalCount,
    incompleteResults,
    external: repos.filter(r => !isTeam(r)),
    team: repos.filter(isTeam).map(r => ({ ...r, team: true })),
  };
}

export async function fetchAdoption(gh: GitHubClient, maxPages = 10): Promise<Source<Adoption>> {
  const pages: SearchPage[] = [];
  try {
    for (let page = 1; page <= maxPages; page++) {
      const body = await gh.get<SearchPage>(`/search/code?q=${encodeURIComponent(ADOPTION_QUERY)}&per_page=100&page=${page}`);
      if (!Array.isArray(body.items)) return failed('GitHub code search: the response has no items');
      pages.push(body);
      if (body.items.length < 100 || page * 100 >= Math.min(body.total_count, 1000)) break;
    }
    const repos = reposFromSearch(pages);
    // A fork: find what it was forked from, so forks of our repos are not counted as external
    for (const repo of repos.filter(r => r.fork && !r.team)) {
      const info = await gh.get<{ parent?: { full_name?: string }; source?: { full_name?: string } }>(`/repos/${repo.repo}`);
      repo.forkOf = info.source?.full_name ?? info.parent?.full_name;
    }
    const first = pages[0];
    return { status: 'measured', data: splitAdoption(repos, first?.total_count ?? 0, pages.some(p => p.incomplete_results)) };
  } catch (error) {
    return failed(`GitHub code search: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------- retention

export const RETENTION_WEEKS = [2, 4, 8] as const;
const WEEK_MS = 7 * 24 * 3600 * 1000;

/** true: a run at or after first + N weeks; false: none although the window has passed; 'pending': too early to tell */
export type Active = boolean | 'pending';

export interface RepoRetention {
  repo: string;
  workflow: string;
  team: boolean;
  runs?: number;
  firstRun?: string;
  latestRun?: string;
  active?: Record<`w${(typeof RETENTION_WEEKS)[number]}`, Active>;
  /** Set when this repository's runs could not be read */
  error?: string;
}

export interface WindowSummary { weeks: number; active: number; inactive: number; pending: number }

export interface Retention {
  asOf: string;
  repos: RepoRetention[];
  /** External repositories only */
  external: WindowSummary[];
}

/** Retention for one workflow from its first and latest run (ISO dates), as of `now` */
export function retentionWindows(firstRun: string, latestRun: string, now: Date): Record<`w${(typeof RETENTION_WEEKS)[number]}`, Active> {
  const first = Date.parse(firstRun);
  const latest = Date.parse(latestRun);
  const out = {} as Record<`w${(typeof RETENTION_WEEKS)[number]}`, Active>;
  for (const weeks of RETENTION_WEEKS) {
    const mark = first + weeks * WEEK_MS;
    out[`w${weeks}`] = latest >= mark ? true : now.getTime() < mark ? 'pending' : false;
  }
  return out;
}

export function summariseRetention(repos: RepoRetention[]): WindowSummary[] {
  return RETENTION_WEEKS.map(weeks => {
    const s: WindowSummary = { weeks, active: 0, inactive: 0, pending: 0 };
    for (const r of repos) {
      if (r.team || !r.active) continue;
      const a = r.active[`w${weeks}`];
      if (a === 'pending') s.pending++;
      else if (a) s.active++;
      else s.inactive++;
    }
    return s;
  });
}

interface RunsPage { total_count: number; workflow_runs: Array<{ created_at: string }> }

/** Runs come newest first: the latest is the first item of page 1, the first run the last item of the last page */
export function firstAndLatest(firstPage: RunsPage, lastPage: RunsPage): { runs: number; firstRun?: string; latestRun?: string } {
  const latest = firstPage.workflow_runs[0]?.created_at;
  const oldest = lastPage.workflow_runs[lastPage.workflow_runs.length - 1]?.created_at;
  return { runs: firstPage.total_count, latestRun: latest, firstRun: oldest };
}

export async function fetchRetention(gh: GitHubClient, adoption: Adoption, now: Date, perPage = 100): Promise<Source<Retention>> {
  const repos: RepoRetention[] = [];
  for (const r of [...adoption.external, ...adoption.team]) {
    for (const workflow of r.workflows) {
      const file = workflow.split('/').pop() ?? workflow;
      const base = `/repos/${r.repo}/actions/workflows/${encodeURIComponent(file)}/runs`;
      try {
        const firstPage = await gh.get<RunsPage>(`${base}?per_page=${perPage}&page=1`);
        const lastIndex = Math.max(1, Math.ceil(firstPage.total_count / perPage));
        const lastPage = lastIndex === 1 ? firstPage : await gh.get<RunsPage>(`${base}?per_page=${perPage}&page=${lastIndex}`);
        const { runs, firstRun, latestRun } = firstAndLatest(firstPage, lastPage);
        repos.push({
          repo: r.repo, workflow, team: r.team, runs, firstRun, latestRun,
          ...(firstRun && latestRun ? { active: retentionWindows(firstRun, latestRun, now) } : {}),
        });
      } catch (error) {
        repos.push({ repo: r.repo, workflow, team: r.team, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const data: Retention = { asOf: now.toISOString(), repos, external: summariseRetention(repos) };
  const errors = repos.filter(r => r.error);
  if (errors.length > 0 && errors.length === repos.length) {
    return { status: 'not-measured', reason: `no workflow runs could be read (${errors[0].error})`, data };
  }
  if (errors.length > 0) return { status: 'partial', reason: `${errors.length} of ${repos.length} workflow(s) could not be read`, data };
  return { status: 'measured', data };
}
