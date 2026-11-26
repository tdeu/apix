// src/action/__tests__/combined.test.ts
//
// The combined CI verdict and comment: scan + map + check in one, failing on
// blockers from any section and failing closed when the mirror is unreachable.

import { ScanResult, Finding, ScanSummary } from '../../scan/types';
import { MapValidateResult } from '../../map';
import { CheckResult } from '../../check';
import { Combined, combinedVerdict, renderCombinedComment, CI_MARKER } from '../combined';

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
const mapOf = (valid: boolean, findings: Finding[] = [], errors: MapValidateResult['errors'] = []): MapValidateResult => ({
  schemaVersion: 1, command: 'map-validate', root: '.', map: 'apix.yaml', found: true, valid, errors, findings,
  summary: summary(findings.filter(f => f.severity === 'blocker').length, findings.filter(f => f.severity === 'warning').length),
});
const checkResult = (findings: Finding[], reads = { ok: 1, notFound: 0, failed: 0 }): CheckResult => ({
  schemaVersion: 1, command: 'check', root: '.', map: 'apix.yaml', network: 'testnet',
  checked: { tokens: 1, contracts: 0, accounts: 1 }, notOnNetwork: [], reads, findings,
  summary: summary(findings.filter(f => f.severity === 'blocker').length, findings.filter(f => f.severity === 'warning').length, findings.filter(f => f.severity === 'info').length),
});

const clean = (): Combined => ({ scan: scanOf([]), mapPresent: true, map: mapOf(true), checks: [{ network: 'testnet', outcome: { kind: 'checked', result: checkResult([]) } }], failOn: 'blocker' });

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
    expect(combinedVerdict(c).reasons.join(' ')).toMatch(/could not run/);
  });

  it('fails on an invalid map', () => {
    const c = clean(); c.map = mapOf(false, [], [{ message: 'bad', line: 2 }]); c.checks = [];
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails on a map blocker', () => {
    const c = clean(); c.map = mapOf(true, [finding('blocker')]);
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails on a chain blocker', () => {
    const c = clean(); c.checks = [{ network: 'testnet', outcome: { kind: 'checked', result: checkResult([finding('blocker')]) } }];
    expect(combinedVerdict(c).code).toBe(1);
  });

  it('fails closed when the mirror could not be reached', () => {
    const c = clean(); c.checks = [{ network: 'testnet', error: 'getaddrinfo ENOTFOUND' }];
    const v = combinedVerdict(c);
    expect(v.code).toBe(1);
    expect(v.reasons.join(' ')).toMatch(/mirror node could not be reached/);
  });

  it('fails closed when some chain reads failed', () => {
    const c = clean(); c.checks = [{ network: 'testnet', outcome: { kind: 'checked', result: checkResult([], { ok: 1, notFound: 0, failed: 2 }) } }];
    expect(combinedVerdict(c).reasons.join(' ')).toMatch(/2 testnet mirror reads failed/);
  });

  it('does not fail on warnings by default, but does with fail-on warning', () => {
    const warn = (): Combined => ({ ...clean(), scan: scanOf([finding('warning')]) });
    expect(combinedVerdict(warn()).code).toBe(0);
    expect(combinedVerdict({ ...warn(), failOn: 'warning' }).code).toBe(1);
  });

  it('totals blockers and warnings across all three sections', () => {
    const c: Combined = {
      scan: scanOf([finding('blocker'), finding('warning')]),
      mapPresent: true, map: mapOf(true, [finding('blocker')]),
      checks: [{ network: 'testnet', outcome: { kind: 'checked', result: checkResult([finding('warning')]) } }],
      failOn: 'blocker',
    };
    expect(combinedVerdict(c).totals).toEqual({ blocker: 2, warning: 2 });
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
    const c = clean(); c.checks = [{ network: 'testnet', error: 'ENOTFOUND' }];
    const body = renderCombinedComment(c);
    expect(body).toMatch(/Failing closed/);
  });

  it('skips the map and chain sections note when there is no apix.yaml', () => {
    const c: Combined = { scan: scanOf([]), mapPresent: false, checks: [], failOn: 'blocker' };
    expect(renderCombinedComment(c)).toMatch(/No `apix.yaml`/);
  });
});
