// The proof message (APIX-45): deterministic bytes, order-independent findings
// hash, under one HCS message, and never any path, message or code.

import { createHash } from 'crypto';
import { runVerify, VerifyResult } from '../../verify';
import { DER_PRIVATE_PREFIXES } from '../../scan/rules/secrets';
import { Finding } from '../../scan/types';
import { project, MAP, matchingAdapter, mismatchAdapter, breakingAdapter } from '../../verify/__fixtures__/chain';
import {
  buildProof, encodeProof, parseProof, findingsHash, countedFindingIds, ProofFacts, validateProjectName,
  buildRegisterMessage, parseRegister, proofTopicMemo, MAX_PROOF_BYTES, MAX_PROJECT_BYTES,
} from '../format';
import { ProofError, sanitizeRemote } from '../git';

const COMMIT = 'a'.repeat(40);
const facts = (over: Partial<ProofFacts> = {}): ProofFacts => ({
  apixVersion: '2.3.0', project: 'shop', commit: COMMIT, dirty: false, mapBytes: Buffer.from(MAP), ...over,
});
const sha = (s: string | Buffer) => 'sha256:' + createHash('sha256').update(s).digest('hex');

let clean: VerifyResult;
beforeAll(async () => {
  clean = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter() });
});

function fakeFinding(i: number): Finding {
  return {
    id: createHash('sha256').update(String(i)).digest('hex').slice(0, 16), rule: 'test/rule', area: 'secrets', severity: 'warning',
    source: 'deterministic', title: `Title ${i}`, message: `message ${i}`, fix: 'fix', file: `src/deep/path/file-${i}.ts`, line: i,
  } as Finding;
}

describe('buildProof / encodeProof', () => {
  it('gives the same bytes for the same input, compact and with sorted keys', async () => {
    const again = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter() });
    const a = encodeProof(buildProof(clean, facts()));
    const b = encodeProof(buildProof(again, facts()));
    expect(a).toBe(b);
    expect(a).not.toMatch(/\s/);
    const keys = Object.keys(JSON.parse(a));
    expect(keys).toEqual([...keys].sort());
  });

  it('records a passing run with the fields of the spec', () => {
    const proof = buildProof(clean, facts());
    expect(proof).toMatchObject({
      p: 'apix-proof', v: 1, apix: '2.3.0', project: 'shop', commit: COMMIT, networks: ['testnet'],
      map: sha(MAP), result: 'pass', trust: 'reproducible',
    });
    expect(proof.summary.check.testnet).toEqual({ blocker: 0, warning: expect.any(Number), info: expect.any(Number) });
    expect('repo' in proof).toBe(false);
    expect('dirty' in proof).toBe(false);
    expect(proof.findings).toBe(findingsHash(countedFindingIds(clean)));
  });

  it('publishes a failing result as fail, from the same verdict as apix verify', async () => {
    const failing = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: mismatchAdapter() });
    expect(failing.verdict.verified).toBe(false);
    const proof = buildProof(failing, facts());
    expect(proof.result).toBe('fail');
    expect(proof.summary.check.testnet!.blocker).toBe(failing.verdict.blockers.chain);
  });

  it('counts an unreadable chain as fail, never pass', async () => {
    const unreadable = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: breakingAdapter() });
    expect(buildProof(unreadable, facts()).result).toBe('fail');
  });

  it('records no network when the chain step was skipped (no map)', async () => {
    const noMap = await runVerify(project({ 'src/a.ts': 'export const a = 1;\n' }), { network: 'testnet' });
    const proof = buildProof(noMap, facts({ mapBytes: null }));
    expect(proof.networks).toEqual([]);
    expect(proof.summary.check).toEqual({});
    expect(proof.map).toBeNull();
  });

  it('refuses an invalid map (verify exits 2 there): never a pass', async () => {
    const invalid = await runVerify(project({ 'apix.yaml': 'apix: 1\nproject: p\n' }), { network: 'testnet' });
    expect(invalid.verdict.verified).toBe(true); // why the refusal matters
    expect(() => buildProof(invalid, facts())).toThrow(ProofError);
    expect(() => buildProof(invalid, facts())).toThrow(/not valid/);
  });

  it('marks a dirty tree as self-reported, and only then', () => {
    const proof = buildProof(clean, facts({ dirty: true }));
    expect(proof.dirty).toBe(true);
    expect(proof.trust).toBe('self-reported');
  });

  it('adds repo only when given', () => {
    expect(buildProof(clean, facts({ repo: 'https://github.com/tdeu/apix' })).repo).toBe('https://github.com/tdeu/apix');
  });

  it('stays under 1,024 bytes with 500 findings, a long project name and a repo', () => {
    const many: VerifyResult = { ...clean, scan: { ...clean.scan, findings: Array.from({ length: 500 }, (_, i) => fakeFinding(i)) } };
    const text = encodeProof(buildProof(many, facts({ project: 'p'.repeat(MAX_PROJECT_BYTES), repo: 'https://github.com/some-organisation/some-fairly-long-repository-name' })));
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_PROOF_BYTES);
  });

  it('refuses a message over 1,024 bytes with a clear error', () => {
    const proof = buildProof(clean, facts());
    expect(() => encodeProof({ ...proof, repo: 'https://example.com/' + 'x'.repeat(1100) })).toThrow(/1024 bytes|at most 1024/);
  });

  it('never carries a path, message, title, rule or code from a finding', async () => {
    const key = DER_PRIVATE_PREFIXES.ECDSA + 'cd'.repeat(32);
    const leaky = await runVerify(project({ 'apix.yaml': MAP, 'src/secret-place/config.ts': `export const k = "${key}";\n` }), { network: 'testnet', adapter: matchingAdapter() });
    expect(leaky.scan.findings.length).toBeGreaterThan(0);
    const text = encodeProof(buildProof(leaky, facts()));
    for (const f of [...leaky.scan.findings, ...(leaky.map.present ? leaky.map.result.findings : [])]) {
      expect(text).not.toContain(f.id);
      expect(text).not.toContain(f.message);
      expect(text).not.toContain(f.title);
      expect(text).not.toContain(f.rule);
      if (f.file) expect(text).not.toContain(f.file);
    }
    expect(text).not.toContain('secret-place');
    expect(text).not.toContain(key.slice(-16));
  });
});

describe('findingsHash', () => {
  it('does not depend on order', () => {
    expect(findingsHash(['b', 'a', 'c'])).toBe(findingsHash(['c', 'b', 'a']));
    expect(findingsHash(['a'])).not.toBe(findingsHash(['b']));
  });
  it('is the hash of the sorted ids as compact JSON (documented in docs/proof.md)', () => {
    expect(findingsHash(['b', 'a'])).toBe(sha('["a","b"]'));
    expect(findingsHash([])).toBe(sha('[]'));
  });
  it('covers scan, map and chain findings that counted', async () => {
    const failing = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: mismatchAdapter() });
    const ids = countedFindingIds(failing);
    const chain = failing.check.ran && !('error' in failing.check) && failing.check.outcome.kind === 'checked' ? failing.check.outcome.result.findings : [];
    expect(chain.length).toBeGreaterThan(0);
    for (const f of chain) expect(ids).toContain(f.id);
  });
});

describe('project names', () => {
  it('accepts 86 bytes and refuses 87 (the topic memo limit)', () => {
    expect(() => validateProjectName('p'.repeat(86))).not.toThrow();
    expect(() => validateProjectName('p'.repeat(87))).toThrow(/at most 86/);
    expect(Buffer.byteLength(proofTopicMemo('p'.repeat(86)))).toBe(100);
  });
  it('counts bytes, not characters', () => {
    expect(() => validateProjectName('é'.repeat(44))).toThrow(ProofError); // 88 bytes
  });
});

describe('parseProof', () => {
  it('reads back what buildProof wrote', () => {
    const text = encodeProof(buildProof(clean, facts({ dirty: true, repo: 'https://github.com/o/r' })));
    const parsed = parseProof(text);
    expect(parsed.valid).toBe(true);
    if (parsed.valid) expect(parsed.value.trust).toBe('self-reported');
  });
  it.each([
    ['not JSON', 'hello', /not JSON/],
    ['a wrong protocol', { p: 'other' }, /p/],
    ['a result that contradicts the counts', 'pass-with-blockers', /result does not match/],
    ['dirty without self-reported', 'dirty-reproducible', /self-reported/],
    ['an unknown field', 'extra', /extra|Unrecognized/i],
    ['a repo with credentials', 'repo-creds', /repo/],
  ])('reports %s as invalid', (_label, input, reason) => {
    const base = buildProof(clean, facts());
    const variants: Record<string, unknown> = {
      'pass-with-blockers': { ...base, summary: { ...base.summary, scan: { blocker: 1, warning: 0, info: 0 } } },
      'dirty-reproducible': { ...base, dirty: true },
      extra: { ...base, path: 'src/x.ts' },
      'repo-creds': { ...base, repo: 'https://user:tok@github.com/o/r' },
    };
    const text = typeof input === 'string' ? (variants[input] ? JSON.stringify(variants[input]) : input) : JSON.stringify(input);
    const parsed = parseProof(text);
    expect(parsed.valid).toBe(false);
    if (!parsed.valid) expect(parsed.reason).toMatch(reason);
  });
  it('accepts the reserved "attested" trust level', () => {
    expect(parseProof(JSON.stringify({ ...buildProof(clean, facts()), trust: 'attested' })).valid).toBe(true);
  });
});

describe('HCS-2 register message', () => {
  it('is the spec shape, compact', () => {
    const text = buildRegisterMessage('0.0.1234', 'shop');
    expect(JSON.parse(text)).toEqual({ p: 'hcs-2', op: 'register', t_id: '0.0.1234', m: 'apix:shop' });
    expect(parseRegister(text).valid).toBe(true);
  });
  it('rejects other operations and bad topic ids', () => {
    expect(parseRegister('{"p":"hcs-2","op":"delete","uid":"1"}').valid).toBe(false);
    expect(parseRegister('{"p":"hcs-2","op":"register","t_id":"abc"}').valid).toBe(false);
  });
});

describe('sanitizeRemote (--repo)', () => {
  it.each([
    ['https://user:ghp_secrettoken@github.com/tdeu/apix.git', 'https://github.com/tdeu/apix'],
    ['https://github.com/tdeu/apix', 'https://github.com/tdeu/apix'],
    ['git@github.com:tdeu/apix.git', 'https://github.com/tdeu/apix'],
    ['ssh://git@GitHub.com:22/tdeu/apix.git', 'https://github.com/tdeu/apix'],
    ['https://gitlab.com/group/sub/repo.git?x=1#frag', 'https://gitlab.com/group/sub/repo'],
  ])('%s -> %s', (raw, expected) => {
    expect(sanitizeRemote(raw)).toBe(expected);
    expect(sanitizeRemote(raw)).not.toMatch(/secret|@/);
  });
  it.each(['/home/me/repo', 'C:\\repos\\x', 'file:///srv/repo.git'])('refuses a local remote %s', raw => {
    expect(() => sanitizeRemote(raw)).toThrow(ProofError);
  });
});

describe('accepted blockers in the proof (APIX-74)', () => {
  const acceptedBlocker = (i: number) => ({
    id: `a${i}`.padEnd(16, '0'), rule: 'secrets/private-key-in-source', severity: 'blocker' as const, by: 'allowlist' as const,
    reason: 'reviewed', acceptedBy: 'Ada <ada@example.com>', acceptedAt: '2026-12-28T10:00:00Z',
  });

  it('records how many blockers were accepted, only when there are some', () => {
    expect('accepted' in buildProof(clean, facts())).toBe(false);
    const proof = buildProof({ ...clean, accepted: [acceptedBlocker(1)] }, facts());
    expect(proof.accepted).toBe(1);
    expect(proof.result).toBe('pass'); // an accepted blocker does not count
    expect(parseProof(encodeProof(proof))).toEqual({ valid: true, value: proof });
  });

  it('old proofs (no accepted field) still validate, and accepted must be a positive integer', () => {
    const old = encodeProof(buildProof(clean, facts()));
    expect(parseProof(old).valid).toBe(true);
    const withZero = JSON.stringify({ ...JSON.parse(old), accepted: 0 });
    expect(parseProof(withZero)).toEqual({ valid: false, reason: expect.stringMatching(/^accepted:/) });
  });

  it('stays under 1,024 bytes with 999 accepted blockers, a long project name and a repo', () => {
    const many: VerifyResult = { ...clean, accepted: Array.from({ length: 999 }, (_, i) => acceptedBlocker(i)) };
    const text = encodeProof(buildProof(many, facts({ project: 'p'.repeat(MAX_PROJECT_BYTES), repo: 'https://github.com/some-organisation/some-fairly-long-repository-name' })));
    expect(JSON.parse(text).accepted).toBe(999);
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_PROOF_BYTES);
  });
});
