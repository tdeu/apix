// Adoption metrics (APIX-58). No network: every source is parsed from a
// RECORDED public response (recorded 2026-12-23). npm and GitHub responses are
// in src/metrics/__fixtures__, trimmed to the fields read; mirror node responses
// are in src/adapters/hedera/__fixtures__ as metrics-*.json (the folder
// allow-listed for public keys and guarded by fixtures-public.test.ts):
// - npm-range.json: api.npmjs.org/downloads/range/2026-10-01:2026-12-22/apix-hedera;
// - search-workflows.json: GitHub code search `"uses: tdeu/apix" path:.github/workflows`
//   (0 results: no public workflow uses the Action yet);
// - search-readme.json: the same search without the path filter (1 hit, tdeu/apix README);
// - runs-page-first.json / runs-page-last.json: tdeu/apix apix-scan.yml runs,
//   per_page=3, pages 1 and 16 (newest and oldest);
// - metrics-registry-*.json, metrics-apix-topic*.json: the testnet registry 0.0.11969806 and
//   APIX's own proof topic 0.0.11997790; the rewards-shop topic and the operator
//   account are the attest fixtures in src/adapters/hedera/__fixtures__.
// Cases that do not exist in public data (an external adopter, a fork, a rate
// limit) are DERIVED from those recordings, one field changed, and labelled.

import * as fs from 'fs';
import * as path from 'path';
import { FetchLike, MirrorClient } from '../../adapters/hedera/mirror';
import { respond } from '../../verify/__fixtures__/chain';
import {
  ADOPTION_QUERY, GitHubClient, GitHubFetch, GitHubResponse, fetchAdoption, fetchRetention, firstAndLatest,
  reposFromSearch, retentionWindows, splitAdoption, summariseRetention,
} from '../github';
import { fetchNpmDownloads, parseNpmRange } from '../npm';
import { isTeamAccount, isTeamRepo } from '../own';
import { fetchNetworkProofs, summariseValue, summariseVerified } from '../proofs';
import { MetricsReport, collectMetrics, renderMarkdown } from '../report';

const FIX = path.join(__dirname, '..', '__fixtures__');
const ATTEST_FIX = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const load = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const loadAttest = (name: string) => JSON.parse(fs.readFileSync(path.join(ATTEST_FIX, name), 'utf8'));
const NOW = new Date('2026-12-23T12:00:00Z');
const noSleep = async () => {};

// ------------------------------------------------------------------ helpers

function ghResponse(status: number, body: unknown, headers: Record<string, string> = {}): GitHubResponse {
  return { ...respond(status, body), headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } };
}

/** Routes GitHub URLs (path + query) by regex; records what was asked */
function fakeGitHub(routes: Array<[RegExp, () => GitHubResponse]>) {
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetchImpl: GitHubFetch = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    const rel = url.replace('https://api.github.com', '');
    for (const [re, make] of routes) if (re.test(rel)) return make();
    return ghResponse(404, { message: 'Not Found' });
  };
  return { fetchImpl, calls };
}

function mirrorFor(routes: Array<[RegExp, unknown]>): MirrorClient {
  const fetchImpl: FetchLike = async url => {
    const rel = url.replace(/^https?:\/\/[^/]+\/api\/v1/, '');
    for (const [re, body] of routes) if (re.test(rel)) return respond(200, body);
    return respond(404, {});
  };
  return new MirrorClient({ network: 'testnet', fetchImpl, sleep: noSleep, maxRetries: 0 });
}

const recordedMirror = () => mirrorFor([
  [/^\/topics\/0\.0\.11969806$/, loadAttest('metrics-registry-topic.json')],
  [/^\/topics\/0\.0\.11969806\/messages\?/, loadAttest('metrics-registry-messages.json')],
  [/^\/topics\/0\.0\.11997790$/, loadAttest('metrics-apix-topic.json')],
  [/^\/topics\/0\.0\.11997790\/messages\?/, loadAttest('metrics-apix-topic-messages.json')],
  [/^\/topics\/0\.0\.11969875$/, loadAttest('proof-topic-info.json')],
  [/^\/topics\/0\.0\.11969875\/messages\?/, loadAttest('proof-topic-messages.json')],
  [/^\/accounts\/0\.0\.10780747$/, loadAttest('account-operator.json')],
]);

/** DERIVED: the recorded tdeu/apix README hit, owned by someone else */
function derivedItem(fullName: string, fork = false) {
  const item = load('search-readme.json').items[0];
  const owner = fullName.split('/')[0];
  return { ...item, path: '.github/workflows/apix.yml', repository: { ...item.repository, full_name: fullName, fork, html_url: `https://github.com/${fullName}`, owner: { login: owner } } };
}

// ------------------------------------------------------------------ installs

describe('installs (npm downloads, recorded)', () => {
  it('sums the recorded daily counts', () => {
    const body = load('npm-range.json');
    const parsed = parseNpmRange(body);
    expect(parsed.status).toBe('measured');
    const expected = (body.downloads as Array<{ downloads: number }>).reduce((n, d) => n + d.downloads, 0);
    expect(parsed.data).toMatchObject({ package: 'apix-hedera', start: '2026-10-01', end: '2026-12-22', total: expected });
    expect(parsed.data!.daily).toHaveLength(body.downloads.length);
    expect(parsed.data!.total).toBeGreaterThan(0);
  });

  it('asks npm for the --since range', async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async url => { urls.push(url); return respond(200, load('npm-range.json')); };
    await fetchNpmDownloads(fetchImpl, '2026-10-01', '2026-12-22');
    expect(urls).toEqual(['https://api.npmjs.org/downloads/range/2026-10-01:2026-12-22/apix-hedera']);
  });

  it('is not measured (never 0) when npm fails or answers with an error', async () => {
    const down: FetchLike = async () => { throw new Error('getaddrinfo ENOTFOUND api.npmjs.org'); };
    const r1 = await fetchNpmDownloads(down, '2026-10-01', '2026-12-22');
    expect(r1).toEqual({ status: 'not-measured', reason: expect.stringContaining('ENOTFOUND') });
    const notFound: FetchLike = async () => respond(404, { error: 'package apix-hedera not found' });
    const r2 = await fetchNpmDownloads(notFound, '2026-10-01', '2026-12-22');
    expect(r2.status).toBe('not-measured');
    expect(r2.data).toBeUndefined();
    expect(parseNpmRange({ start: '2026-10-01', end: '2026-12-22' }).status).toBe('not-measured');
  });
});

// ------------------------------------------------------------------ adoption

describe('adoption (GitHub code search)', () => {
  it('parses the recorded workflow search: 0 public repositories today', async () => {
    const gh = fakeGitHub([[/^\/search\/code\?/, () => ghResponse(200, load('search-workflows.json'))]]);
    const result = await fetchAdoption(new GitHubClient({ token: 'test-token', fetchImpl: gh.fetchImpl, sleep: noSleep }));
    expect(result.status).toBe('measured');
    expect(result.data).toMatchObject({ totalCount: 0, external: [], team: [] });
    expect(decodeURIComponent(gh.calls[0].url)).toContain(ADOPTION_QUERY);
    expect(gh.calls[0].auth).toBe('Bearer test-token');
  });

  it('counts our own repositories and forks of them as the APIX team, not as adoption', () => {
    const readme = load('search-readme.json'); // recorded: tdeu/apix
    const repos = reposFromSearch([
      readme,
      // DERIVED: an external adopter (two workflows), a team repo under 0xfishbone, a fork of tdeu/apix, a private repo
      { total_count: 5, incomplete_results: false, items: [
        derivedItem('example-org/derived-app'),
        { ...derivedItem('example-org/derived-app'), path: '.github/workflows/release.yml' },
        derivedItem('0xfishbone/rewards-shop-demo'),
        derivedItem('someone/apix', true),
        { ...derivedItem('example-org/private-app'), repository: { ...derivedItem('example-org/private-app').repository, private: true } },
      ] },
    ]);
    repos.find(r => r.repo === 'someone/apix')!.forkOf = 'tdeu/apix';
    const adoption = splitAdoption(repos, 6, false);
    expect(adoption.external.map(r => r.repo)).toEqual(['example-org/derived-app']);
    expect(adoption.external[0].workflows).toEqual(['.github/workflows/apix.yml', '.github/workflows/release.yml']);
    expect(adoption.team.map(r => r.repo).sort()).toEqual(['0xfishbone/rewards-shop-demo', 'someone/apix', 'tdeu/apix']);
  });

  it('looks up a fork\'s parent so a fork of ours is not external', async () => {
    const gh = fakeGitHub([
      [/^\/search\/code\?/, () => ghResponse(200, { total_count: 1, incomplete_results: false, items: [derivedItem('someone/apix', true)] })],
      [/^\/repos\/someone\/apix$/, () => ghResponse(200, { full_name: 'someone/apix', fork: true, parent: { full_name: 'tdeu/apix' }, source: { full_name: 'tdeu/apix' } })],
    ]);
    const result = await fetchAdoption(new GitHubClient({ token: 't', fetchImpl: gh.fetchImpl, sleep: noSleep }));
    expect(result.data!.external).toEqual([]);
    expect(result.data!.team[0]).toMatchObject({ repo: 'someone/apix', forkOf: 'tdeu/apix', team: true });
  });

  it('waits out a per-minute search rate limit, then retries', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const reset = Math.floor(NOW.getTime() / 1000) + 30;
    const gh = fakeGitHub([[/^\/search\/code\?/, () => (++calls === 1
      ? ghResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })
      : ghResponse(200, load('search-workflows.json')))]]);
    const client = new GitHubClient({ token: 't', fetchImpl: gh.fetchImpl, sleep: async ms => { sleeps.push(ms); }, now: () => NOW.getTime() });
    const result = await fetchAdoption(client);
    expect(result.status).toBe('measured');
    expect(sleeps).toEqual([31000]);
  });

  it('stops with a clear "not measured" when the limit cannot be met in time', async () => {
    const reset = Math.floor(NOW.getTime() / 1000) + 3600;
    const gh = fakeGitHub([[/^\/search\/code\?/, () => ghResponse(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })]]);
    const client = new GitHubClient({ token: 't', fetchImpl: gh.fetchImpl, sleep: noSleep, now: () => NOW.getTime() });
    const result = await fetchAdoption(client);
    expect(result.status).toBe('not-measured');
    expect(result.data).toBeUndefined();
    expect(result.status !== 'measured' && result.reason).toMatch(/rate limit.*61 min.*Run it again later/);
  });

  it('gives up after repeated secondary limits instead of looping', async () => {
    const gh = fakeGitHub([[/^\/search\/code\?/, () => ghResponse(429, {}, { 'retry-after': '5' })]]);
    const result = await fetchAdoption(new GitHubClient({ token: 't', fetchImpl: gh.fetchImpl, sleep: noSleep, maxAttempts: 3 }));
    expect(result.status).toBe('not-measured');
    expect(gh.calls).toHaveLength(3);
  });

  it('a rejected token is not measured, with what to do', async () => {
    const gh = fakeGitHub([[/./, () => ghResponse(401, { message: 'Bad credentials' })]]);
    const result = await fetchAdoption(new GitHubClient({ token: 'bad', fetchImpl: gh.fetchImpl, sleep: noSleep }));
    expect(result.status !== 'measured' && result.reason).toMatch(/GITHUB_TOKEN|gh auth login/);
    expect(JSON.stringify(result)).not.toContain('bad');
  });
});

// ------------------------------------------------------------------ retention

describe('retention (workflow runs)', () => {
  const firstPage = load('runs-page-first.json');
  const lastPage = load('runs-page-last.json');

  it('takes the latest run from page 1 and the first run from the last page', () => {
    expect(firstAndLatest(firstPage, lastPage)).toEqual({ runs: 48, latestRun: '2026-12-23T10:39:38Z', firstRun: '2026-11-25T23:08:49Z' });
  });

  it('computes the 2/4/8-week windows: active, too early, or lapsed', () => {
    const first = '2026-11-25T23:08:49Z';
    const latest = '2026-12-23T10:39:38Z';
    // As recorded: 27 days in, still running. 2 weeks passed; 4 and 8 not yet.
    expect(retentionWindows(first, latest, NOW)).toEqual({ w2: true, w4: 'pending', w8: 'pending' });
    // If nothing ran after that, by March the 4- and 8-week marks have passed.
    expect(retentionWindows(first, latest, new Date('2027-03-01T00:00:00Z'))).toEqual({ w2: true, w4: false, w8: false });
    // Exactly at the mark counts as active.
    expect(retentionWindows('2026-11-01T00:00:00Z', '2026-11-15T00:00:00Z', NOW)).toEqual({ w2: true, w4: false, w8: 'pending' });
    // A single run: inactive at every mark that has passed.
    expect(retentionWindows('2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', NOW)).toEqual({ w2: false, w4: false, w8: false });
  });

  it('reads the recorded runs through the Actions API, paging to the oldest run', async () => {
    const gh = fakeGitHub([
      [/\/actions\/workflows\/apix-scan\.yml\/runs\?per_page=3&page=1$/, () => ghResponse(200, firstPage)],
      [/\/actions\/workflows\/apix-scan\.yml\/runs\?per_page=3&page=16$/, () => ghResponse(200, lastPage)],
    ]);
    // DERIVED: tdeu/apix's recorded runs, served as an external adopter's
    const adoption = splitAdoption([{ repo: 'example-org/derived-app', url: 'https://github.com/example-org/derived-app', workflows: ['.github/workflows/apix-scan.yml'], fork: false, team: false }], 1, false);
    const result = await fetchRetention(new GitHubClient({ token: 't', fetchImpl: gh.fetchImpl, sleep: noSleep }), adoption, NOW, 3);
    expect(result.status).toBe('measured');
    expect(result.data!.repos[0]).toMatchObject({ runs: 48, firstRun: '2026-11-25T23:08:49Z', latestRun: '2026-12-23T10:39:38Z', active: { w2: true, w4: 'pending', w8: 'pending' } });
    expect(result.data!.external).toEqual([
      { weeks: 2, active: 1, inactive: 0, pending: 0 },
      { weeks: 4, active: 0, inactive: 0, pending: 1 },
      { weeks: 8, active: 0, inactive: 0, pending: 1 },
    ]);
  });

  it('leaves team repositories out of the external windows', () => {
    const summary = summariseRetention([
      { repo: 'tdeu/apix', workflow: 'w', team: true, active: { w2: true, w4: true, w8: true } },
      { repo: 'example-org/a', workflow: 'w', team: false, active: { w2: false, w4: false, w8: 'pending' } },
    ]);
    expect(summary).toEqual([
      { weeks: 2, active: 0, inactive: 1, pending: 0 },
      { weeks: 4, active: 0, inactive: 1, pending: 0 },
      { weeks: 8, active: 0, inactive: 0, pending: 1 },
    ]);
  });

  it('is not measured when no run could be read, and partial when some could not', async () => {
    const two = splitAdoption([
      { repo: 'example-org/a', url: '', workflows: ['.github/workflows/apix.yml'], fork: false, team: false },
      { repo: 'example-org/b', url: '', workflows: ['.github/workflows/apix.yml'], fork: false, team: false },
    ], 2, false);
    const none = fakeGitHub([]);
    const r1 = await fetchRetention(new GitHubClient({ token: 't', fetchImpl: none.fetchImpl, sleep: noSleep }), two, NOW);
    expect(r1.status).toBe('not-measured');
    const some = fakeGitHub([[/example-org\/a\//, () => ghResponse(200, firstPage)]]);
    const r2 = await fetchRetention(new GitHubClient({ token: 't', fetchImpl: some.fetchImpl, sleep: noSleep }), two, NOW, 100);
    expect(r2.status).toBe('partial');
    expect(r2.data!.repos.find(r => r.repo === 'example-org/b')!.error).toMatch(/not found/);
  });
});

// ------------------------------------------------------------------ verified / value

describe('verified and value (recorded registry)', () => {
  it('reads both recorded registry entries, latest proof and blockers first vs latest', async () => {
    const result = await fetchNetworkProofs(recordedMirror(), 'testnet');
    expect(result.status).toBe('measured');
    const byName = Object.fromEntries(result.data!.projects.map(p => [p.project, p]));
    expect(Object.keys(byName).sort()).toEqual(['apix', 'rewards-shop']);
    expect(byName['rewards-shop']).toMatchObject({
      topicId: '0.0.11969875', team: true, repo: 'https://github.com/tdeu/rewards-shop-demo', validProofs: 2,
      first: { result: 'fail', blockers: 1 }, latest: { result: 'pass', blockers: 0 },
    });
    expect(byName.apix).toMatchObject({ topicId: '0.0.11997790', team: true, validProofs: 1, latest: { result: 'pass', blockers: 0 } });
  });

  it('both registry entries are ours: external verified reads 0, and the team value is listed apart', async () => {
    const { data } = await fetchNetworkProofs(recordedMirror(), 'testnet');
    expect(summariseVerified(data!.projects, new Date('2026-10-01'))).toEqual({ projects: 0, withProof: 0, pass: 0, fail: 0, newSince: 0 });
    expect(summariseValue(data!.projects)).toEqual({ projects: 0, firstBlockers: 0, latestBlockers: 0, fixed: 0 });
    expect(summariseValue(data!.projects, true)).toEqual({ projects: 1, firstBlockers: 1, latestBlockers: 0, fixed: 1 });
  });

  it('DERIVED: an entry paid by another account with a non-team repo counts as external', async () => {
    const { data } = await fetchNetworkProofs(recordedMirror(), 'testnet');
    const external = data!.projects.map(p => ({ ...p, team: false }));
    expect(summariseVerified(external, new Date('2026-10-01'))).toMatchObject({ withProof: 2, pass: 2, fail: 0, newSince: 2 });
    expect(summariseVerified(external, new Date('2026-12-21T00:00:00Z')).newSince).toBe(2);
    expect(summariseVerified(external, new Date('2027-01-01')).newSince).toBe(0);
  });

  it('is not measured when the registry cannot be read, or the network has no registry', async () => {
    const down = new MirrorClient({ network: 'testnet', fetchImpl: async () => respond(503, {}), sleep: noSleep, maxRetries: 1 });
    const r1 = await fetchNetworkProofs(down, 'testnet');
    expect(r1).toEqual({ status: 'not-measured', reason: expect.stringMatching(/registry 0\.0\.11969806.*HTTP 503/) });
    const r2 = await fetchNetworkProofs(down, 'mainnet');
    expect(r2).toEqual({ status: 'not-measured', reason: 'no APIX proof registry on mainnet' });
  });

  it('team ownership: our owners and our operator account', () => {
    expect(isTeamRepo('tdeu/apix')).toBe(true);
    expect(isTeamRepo('https://github.com/0xFishbone/anything')).toBe(true);
    expect(isTeamRepo('https://github.com/example-org/tdeu')).toBe(false);
    expect(isTeamRepo(undefined)).toBe(false);
    expect(isTeamAccount('0.0.10780747')).toBe(true);
    expect(isTeamAccount('0.0.5')).toBe(false);
  });
});

// ------------------------------------------------------------------ report

describe('report', () => {
  const npmOk: FetchLike = async () => respond(200, load('npm-range.json'));

  it('without a GitHub token, adoption and retention are "not measured", never 0', async () => {
    const report = await collectMetrics({
      since: '2026-10-01', now: NOW, networks: ['testnet'], github: null,
      noTokenReason: 'no GitHub token: set GITHUB_TOKEN', fetchImpl: npmOk, mirrorFor: () => recordedMirror(),
    });
    expect(report.sources.adoption).toEqual({ status: 'not-measured', reason: 'no GitHub token: set GITHUB_TOKEN' });
    expect(report.sources.retention.status).toBe('not-measured');
    const md = renderMarkdown(report);
    const row = (name: string) => md.split('\n').find(l => l.startsWith(`| ${name} |`))!;
    expect(row('Adoption')).toBe('| Adoption | not measured | **not measured**: no GitHub token: set GITHUB_TOKEN |');
    expect(row('Retention')).toMatch(/^\| Retention \| not measured \|/);
    expect(row('Adoption')).not.toMatch(/\b0\b/);
    expect(row('Installs')).toMatch(/npm downloads.*\| measured \|$/);
  });

  it('every source failing renders every row as not measured, with its reason', async () => {
    const down: FetchLike = async () => { throw new Error('offline'); };
    const report = await collectMetrics({
      since: '2026-10-01', now: NOW, networks: ['testnet'], github: null, fetchImpl: down,
      mirrorFor: () => new MirrorClient({ network: 'testnet', fetchImpl: down, sleep: noSleep, maxRetries: 0 }),
    });
    const md = renderMarkdown(report);
    for (const name of ['Installs', 'Adoption', 'Verified', 'Value', 'Retention']) {
      expect(md).toMatch(new RegExp(`\\| ${name} \\| not measured \\| \\*\\*not measured\\*\\*: .+\\|`));
    }
  });

  it('with the recorded data: 0 external, the APIX team listed apart', async () => {
    const gh = fakeGitHub([[/^\/search\/code\?/, () => ghResponse(200, load('search-workflows.json'))]]);
    const report: MetricsReport = await collectMetrics({
      since: '2026-10-01', now: NOW, networks: ['testnet'],
      github: new GitHubClient({ token: 'secret-token-value', fetchImpl: gh.fetchImpl, sleep: noSleep }),
      fetchImpl: npmOk, mirrorFor: () => recordedMirror(),
    });
    const md = renderMarkdown(report);
    expect(md).toContain('| Adoption | 0 external public repo(s) with the APIX Action in a workflow | measured |');
    expect(md).toContain('| Verified | 0 external project(s) with a proof on testnet (latest: 0 pass, 0 fail; 0 new since 2026-10-01) | measured |');
    expect(md).toContain('| Value | no external project with 2+ proofs | measured |');
    expect(md).toContain('| Retention | no external adopting repo to follow | measured |');
    expect(md).toMatch(/project "rewards-shop" .*2 proof\(s\); latest pass .*blockers 1 in the first, 0 in the latest/);
    expect(md).toMatch(/project "apix" .*1 proof\(s\); latest pass/);
    expect(JSON.stringify(report)).not.toContain('secret-token-value');
  });
});
