// src/action/__tests__/combined.test.ts
//
// The combined CI verdict and comment: scan + map + check in one, failing on
// blockers from any section and failing closed when the mirror is unreachable.
// The counts come from the same steps as `apix verify`; the last block runs
// both on the same fixtures and checks they agree. No test touches the network.

import { ScanResult, Finding, ScanSummary } from '../../scan/types';
import { MapValidateResult } from '../../map';
import { CheckResult } from '../../check';
import { MapStep, CheckStep, NO_MAP_WARNING } from '../../verify/steps';
import { runVerify, verifyExitCode } from '../../verify';
import { HederaAdapter } from '../../adapters/hedera';
import { project, respond, MAP, MAP_TWO_NETWORKS, matchingAdapter, mismatchAdapter, breakingAdapter } from '../../verify/__fixtures__/chain';
import { Combined, combinedVerdict, renderCombinedComment, CI_MARKER, CHAIN_SKIPPED } from '../combined';
import { buildCombined, parseNetworks, parseChain } from '../run';

const summary = (blocker = 0, warning = 0, info = 0): ScanSummary => ({ blocker, warning, info });
const finding = (severity: Finding['severity'], over: Partial<Finding> = {}): Finding => ({
  id: 'id', rule: 'r/x', area: 'authority', severity, source: 'deterministic', title: 'T', message: 'M', fix: 'F', file: 'apix.yaml', line: 1, ...over,
});

const scanOf = (findings: Finding[]): ScanResult => ({
  schemaVersion: 2, command: 'scan', root: '.', filesScanned: 1,
  coverage: { filesFound: 1, filesScanned: 1, skipped: [], truncated: false, limits: { maxFiles: 1, maxFileBytes: 1 } } as ScanResult['coverage'],
  gitHistoryChecked: false, gitHistoryShallow: false, findings, suppressed: [], staleAllowlistEntries: [],
  summary: { blocker: findings.filter(f => f.severity === 'blocker').length, warning: findings.filter(f => f.severity === 'warning').length, info: 0 },
});
const mapOf = (valid: boolean, findings: Finding[] = [], errors: MapValidateResult['errors'] = []): MapStep => ({
  present: true,
  result: {
    schemaVersion: 1, command: 'map-validate', root: '.', map: 'apix.yaml', found: true, valid, errors, findings,
    summary: summary(findings.filter(f => f.severity === 'blocker').length, findings.filter(f => f.severity === 'warning').length),
  },
});
const noMap = (): MapStep => ({ present: false, findings: [NO_MAP_WARNING], summary: summary(0, 1) });
const checkResult = (findings: Finding[], reads = { ok: 1, notFound: 0, failed: 0 }): CheckResult => ({
  schemaVersion: 1, command: 'check', root: '.', map: 'apix.yaml', network: 'testnet',
  checked: { tokens: 1, contracts: 0, accounts: 1 }, notOnNetwork: [], reads, findings,
  summary: summary(findings.filter(f => f.severity === 'blocker').length, findings.filter(f => f.severity === 'warning').length, findings.filter(f => f.severity === 'info').length),
});
const checked = (findings: Finding[], reads?: CheckResult['reads']): CheckStep => ({ ran: true, outcome: { kind: 'checked', result: checkResult(findings, reads) } });

const clean = (): Combined => ({ scan: scanOf([]), map: mapOf(true), checks: [{ network: 'testnet', step: checked([]) }], failOn: 'blocker' });

describe('combinedVerdict', () => {
  it('passes when everything is clean', () => {
    const v = combinedVerdict(clean());
    expect(v.code).toBe(0);
    expect(v.reasons).toEqual([]);
  });

  it('fails on a scan blocker', () => {
    const c = clean(); c.scan = scanOf([finding('blocker')]);
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails when the scan could not run', () => {
    const c = clean(); c.scan = { error: 'boom' };
    const v = combinedVerdict(c);
    expect(v.code).toBe(1);
    expect(v.reasons.join(' ')).toMatch(/could not run/);
  });

  it('fails on an invalid map', () => {
    const c = clean(); c.map = mapOf(false, [], [{ message: 'bad', line: 2 }]); c.checks = [];
    const v = combinedVerdict(c);
    expect(v.code).toBe(1);
    expect(v.reasons.join(' ')).toMatch(/apix.yaml is not valid/);
  });

  it('fails on a map blocker', () => {
    const c = clean(); c.map = mapOf(true, [finding('blocker')]);
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails on a chain blocker', () => {
    const c = clean(); c.checks = [{ network: 'testnet', step: checked([finding('blocker')]) }];
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails closed when the mirror could not be reached, and counts it as a blocker (as verify does)', () => {
    const c = clean(); c.checks = [{ network: 'testnet', step: { ran: true, error: 'getaddrinfo ENOTFOUND' } }];
    const v = combinedVerdict(c);
    expect(v.code).toBe(1);
    expect(v.reasons.join(' ')).toMatch(/mirror node could not be reached/);
    expect(v.totals.blocker).toBe(1);
  });

  it('fails closed when some chain reads failed, and still counts that network\'s findings', () => {
    const c = clean(); c.checks = [{ network: 'testnet', step: checked([finding('blocker'), finding('warning')], { ok: 1, notFound: 0, failed: 2 }) }];
    const v = combinedVerdict(c);
    expect(v.reasons.join(' ')).toMatch(/2 testnet mirror reads failed/);
    expect(v.totals).toEqual({ blocker: 1, warning: 1 });
  });

  it('fails closed on a failed read even when no finding came of it', () => {
    const c = clean(); c.checks = [{ network: 'testnet', step: checked([], { ok: 1, notFound: 0, failed: 1 }) }];
    const v = combinedVerdict(c);
    expect(v.code).toBe(1);
    expect(v.totals.blocker).toBe(1);
  });

  it('does not fail on warnings by default, but does with fail-on warning', () => {
    const warn = (): Combined => ({ ...clean(), scan: scanOf([finding('warning')]) });
    expect(combinedVerdict(warn()).code).toBe(0);
    expect(combinedVerdict({ ...warn(), failOn: 'warning' }).code).toBe(1);
  });

  it('totals blockers and warnings across all three sections', () => {
    const c: Combined = {
      scan: scanOf([finding('blocker'), finding('warning')]),
      map: mapOf(true, [finding('blocker')]),
      checks: [{ network: 'testnet', step: checked([finding('warning')]) }],
      failOn: 'blocker',
    };
    expect(combinedVerdict(c).totals).toEqual({ blocker: 2, warning: 2 });
  });

  it('does not count the missing-map warning in CI, even with fail-on warning (open decision, APIX-85)', () => {
    const c: Combined = { scan: scanOf([]), map: noMap(), checks: [], failOn: 'warning' };
    const v = combinedVerdict(c);
    expect(v.code).toBe(0);
    expect(v.totals).toEqual({ blocker: 0, warning: 0 });
  });
});

describe('renderCombinedComment', () => {
  it('has the marker, all three sections, and a clear verdict', () => {
    const body = renderCombinedComment(clean());
    expect(body).toContain(CI_MARKER);
    expect(body).toContain('Secrets & Hedera scan');
    expect(body).toContain('Production map');
    expect(body).toContain('Chain check — testnet');
    expect(body).toContain('All clear');
  });

  it('shows "Failing closed" when the mirror is unreachable', () => {
    const c = clean(); c.checks = [{ network: 'testnet', step: { ran: true, error: 'ENOTFOUND' } }];
    expect(renderCombinedComment(c)).toMatch(/Failing closed/);
  });

  it('skips the map and chain sections note when there is no apix.yaml', () => {
    const c: Combined = { scan: scanOf([]), map: noMap(), checks: [], failOn: 'blocker' };
    expect(renderCombinedComment(c)).toMatch(/No `apix.yaml`/);
  });

  it('says why a network was skipped', () => {
    const c = clean(); c.checks = [{ network: 'mainnet', step: { ran: false, skipped: 'the map does not declare mainnet' } }];
    expect(renderCombinedComment(c)).toMatch(/Chain check — mainnet\n\nSkipped: the map does not declare mainnet\./);
  });
});

describe('parseNetworks', () => {
  it('defaults to testnet and accepts a comma list', () => {
    expect(parseNetworks(undefined)).toEqual(['testnet']);
    expect(parseNetworks('testnet, mainnet')).toEqual(['testnet', 'mainnet']);
  });

  it('refuses anything but testnet or mainnet, like apix verify --network', () => {
    expect(() => parseNetworks('testnet,previewnet')).toThrow(/"testnet" and\/or "mainnet", not "previewnet"/);
  });

  it('refuses an empty list instead of checking no chain without saying so, and points to chain: false', () => {
    expect(() => parseNetworks('')).toThrow(/lists no network.*chain: 'false'/);
    expect(() => parseNetworks(' , ')).toThrow(/lists no network/);
  });
});

describe('parseChain', () => {
  it('defaults to true (users keep the chain check)', () => {
    expect(parseChain(undefined)).toBe(true);
    expect(parseChain('true')).toBe(true);
  });

  it('is false only when set to false', () => {
    expect(parseChain('false')).toBe(false);
  });

  it('refuses anything else rather than guessing', () => {
    for (const raw of ['', 'no', 'False', '0']) expect(() => parseChain(raw)).toThrow(/"true" or "false"/);
  });
});

describe('chain: false (the chain step skipped by configuration)', () => {
  const noFetch = () => new HederaAdapter({ network: 'testnet', sleep: async () => {}, fetchImpl: async () => { throw new Error('the chain must not be read'); } });

  it('runs scan and map validate, reads nothing from the chain, and says so in the comment', async () => {
    const dir = project({ 'apix.yaml': MAP });
    const combined = await buildCombined(dir, ['testnet'], 'blocker', { chain: false, adapter: noFetch });
    expect(combined.checks).toEqual([]);
    expect(combined.chainSkippedByConfig).toBe(true);
    expect(combined.map.present).toBe(true);
    expect('findings' in combined.scan).toBe(true);
    const body = renderCombinedComment(combined);
    expect(body).toContain(CHAIN_SKIPPED);
    expect(body).toContain('Chain check skipped by configuration');
    expect(body).toContain('not a pass of the chain check');
    // never the "all clear" a verified chain gets
    expect(body).not.toContain('All clear');
    expect(body).not.toMatch(/The chain matches the map/);
  });

  it('still fails on scan or map blockers', async () => {
    const dir = project({ 'apix.yaml': 'apix: 1\nproject: p\n' });
    const combined = await buildCombined(dir, ['testnet'], 'blocker', { chain: false, adapter: noFetch });
    const v = combinedVerdict(combined);
    expect(v.code).toBe(1);
    expect(renderCombinedComment(combined, v)).toContain(CHAIN_SKIPPED);
  });

  it('says the chain was skipped even without an apix.yaml', async () => {
    const dir = project({ 'src/a.ts': 'export const a = 1;\n' });
    const body = renderCombinedComment(await buildCombined(dir, ['testnet'], 'blocker', { chain: false }));
    expect(body).toContain(CHAIN_SKIPPED);
  });

  it('is off by default: the same project gets its chain checked', async () => {
    const dir = project({ 'apix.yaml': MAP });
    const combined = await buildCombined(dir, ['testnet'], 'blocker', { adapter: () => matchingAdapter() });
    expect(combined.chainSkippedByConfig).toBeUndefined();
    expect(combined.checks.map(c => c.network)).toEqual(['testnet']);
    expect(renderCombinedComment(combined)).not.toContain(CHAIN_SKIPPED);
  });
});

describe('the Action and apix verify agree (same steps, same fixtures)', () => {
  it('a mismatch fixture (the map says svc holds the admin key, the chain says otherwise): same blockers, same verdict', async () => {
    const dir = project({ 'apix.yaml': MAP });
    const verify = await runVerify(dir, { network: 'testnet', adapter: mismatchAdapter() });
    const combined = await buildCombined(dir, ['testnet'], 'blocker', { adapter: () => mismatchAdapter() });
    const verdict = combinedVerdict(combined);

    expect(verify.verdict.blockers.chain).toBeGreaterThanOrEqual(1);
    expect(verdict.totals.blocker).toBe(verify.verdict.blockers.total);
    expect(verdict.totals.warning).toBe(verify.verdict.warnings);
    expect(verdict.code).toBe(verifyExitCode(verify));
    expect(verdict.code).toBe(1);
    expect(verify.verdict.verified).toBe(false);
    const body = renderCombinedComment(combined, verdict);
    expect(body).toContain(`${verify.verdict.blockers.chain} testnet chain blocker(s)`);
    expect(body).toContain('Must be fixed before merging');
  });

  it.each([
    ['a matching chain', MAP, () => matchingAdapter()],
    ['unreadable token reads', MAP, () => breakingAdapter()],
  ])('%s: same blockers, warnings and pass/fail', async (_name, map, adapter) => {
    const dir = project({ 'apix.yaml': map });
    const verify = await runVerify(dir, { network: 'testnet', adapter: adapter() });
    const verdict = combinedVerdict(await buildCombined(dir, ['testnet'], 'blocker', { adapter }));
    expect(verdict.totals).toEqual({ blocker: verify.verdict.blockers.total, warning: verify.verdict.warnings });
    expect(verdict.code).toBe(verifyExitCode(verify));
  });

  it('an invalid map fails both (verify exits 2, the Action keeps its 0/1 contract and exits 1)', async () => {
    const dir = project({ 'apix.yaml': 'apix: 1\nproject: p\n' });
    const verify = await runVerify(dir, { network: 'testnet', adapter: matchingAdapter() });
    const combined = await buildCombined(dir, ['testnet'], 'blocker', { adapter: () => matchingAdapter() });
    expect(verifyExitCode(verify)).toBe(2);
    expect(combinedVerdict(combined).code).toBe(1);
    expect(combined.checks).toEqual([]);
  });

  it('scans once across several networks: the scan counts once in the totals', async () => {
    const dir = project({ 'apix.yaml': MAP_TWO_NETWORKS, 'src/a.ts': 'export const a = 1;\n' });
    const one = combinedVerdict(await buildCombined(dir, ['testnet'], 'blocker', { adapter: n => mismatchAdapter(n) }));
    const two = await buildCombined(dir, ['testnet', 'mainnet'], 'blocker', { adapter: n => mismatchAdapter(n) });
    const v = combinedVerdict(two);
    expect(two.checks.map(c => c.network)).toEqual(['testnet', 'mainnet']);
    const perNetwork = await runVerify(dir, { network: 'mainnet', adapter: mismatchAdapter('mainnet') });
    // two networks = one scan + one map + two chain checks
    expect(v.totals.blocker).toBe(one.totals.blocker + perNetwork.verdict.blockers.chain);
  });

  it('skips a network the map does not declare, like verify (no chain read)', async () => {
    const dir = project({ 'apix.yaml': MAP });
    let fetches = 0;
    const counting = () => new HederaAdapter({ network: 'mainnet', sleep: async () => {}, fetchImpl: async () => { fetches++; return respond(404, {}); } });
    const combined = await buildCombined(dir, ['testnet', 'mainnet'], 'blocker', { adapter: n => (n === 'mainnet' ? counting() : matchingAdapter()) });
    const mainnet = combined.checks.find(c => c.network === 'mainnet');
    expect(mainnet?.step).toEqual({ ran: false, skipped: 'the map does not declare mainnet' });
    const verify = await runVerify(dir, { network: 'mainnet', adapter: counting() });
    expect(verify.check).toEqual(mainnet?.step);
    expect(fetches).toBe(0);
  });

  it('no apix.yaml: verify warns, the Action does not count it (kept on purpose, see CI_COUNTS_MISSING_MAP)', async () => {
    const dir = project({ 'src/a.ts': 'export const a = 1;\n' });
    const verify = await runVerify(dir, { network: 'testnet' });
    const combined = await buildCombined(dir, ['testnet'], 'warning');
    expect(verifyExitCode(verify, true)).toBe(1);
    expect(combinedVerdict(combined).code).toBe(0);
    expect(combined.checks).toEqual([]);
  });
});
