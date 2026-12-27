// The README badge (APIX-46). No network: every mirror envelope is a
// RECORDED public testnet response:
// - topic 0.0.11997790: APIX's own proof topic, proof #1 (pass, reproducible,
//   commit 7f70b9b), recorded for APIX-58 (metrics-apix-topic*.json);
// - topic 0.0.11969875: the rewards-shop topic, #1 fail at ba4e397 and #2 pass
//   at 4434411 (proof-topic*.json).
// Cases that cannot exist on testnet without publishing junk are DERIVED from
// those recordings, one thing changed, and labelled DERIVED.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MirrorClient, FetchLike } from '../../adapters/hedera/mirror';
import { MAP as BASE_MAP, respond } from '../../verify/__fixtures__/chain';
import { BADGE_BEGIN, BADGE_END, badgeFor, latestBadge, mergeBadgeBlock, proofBadge, removeBadgeBlock, shieldsBadgeUrl, shieldsSegment } from '../badge';
import { parseProof, ProofMessage } from '../format';
import { ProofError } from '../git';
import { listProofs } from '../read';
import { formatBadgeResult } from '../report';

const FIX = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const recorded = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const APIX_TOPIC = '0.0.11997790';
const SHOP_TOPIC = '0.0.11969875';
const esc = (id: string) => id.replace(/\./g, '\\.');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

/** Routes by path; anything else is a 404 */
function mirrorFor(routes: Array<[RegExp, unknown]>): MirrorClient {
  const fetchImpl: FetchLike = async url => {
    const rel = url.replace(/^https?:\/\/[^/]+\/api\/v1/, '');
    for (const [re, body] of routes) if (re.test(rel)) return respond(200, body);
    return respond(404, {});
  };
  return new MirrorClient({ network: 'testnet', fetchImpl, sleep: async () => {}, maxRetries: 0 });
}

const apixRoutes = (messages: unknown = recorded('metrics-apix-topic-messages.json')): Array<[RegExp, unknown]> => [
  [new RegExp(`^/topics/${esc(APIX_TOPIC)}$`), recorded('metrics-apix-topic.json')],
  [new RegExp(`^/topics/${esc(APIX_TOPIC)}/messages\\?`), messages],
];

const shopRoutes = (messages: unknown = recorded('proof-topic-messages.json')): Array<[RegExp, unknown]> => [
  [new RegExp(`^/topics/${esc(SHOP_TOPIC)}$`), recorded('proof-topic-info.json')],
  [new RegExp(`^/topics/${esc(SHOP_TOPIC)}/messages\\?`), messages],
];

/** APIX's recorded proof #1 */
function apixProof(): { proof: ProofMessage; consensusTimestamp: string } {
  const m = recorded('metrics-apix-topic-messages.json').messages[0];
  const parsed = parseProof(unb64(m.message));
  if (!parsed.valid) throw new Error(parsed.reason);
  return { proof: parsed.value, consensusTimestamp: m.consensus_timestamp };
}

/** DERIVED: APIX's recorded page with its one message re-encoded as `edit` makes it */
function apixPageWith(edit: (proof: Record<string, unknown>) => void) {
  const page = recorded('metrics-apix-topic-messages.json');
  const proof = JSON.parse(unb64(page.messages[0].message));
  edit(proof);
  page.messages[0].message = b64(JSON.stringify(proof));
  return page;
}

const APIX_MARKDOWN =
  '[![APIX verified on testnet, proof #1 of 2026-12-23](https://img.shields.io/badge/APIX-verified%20%C2%B7%20testnet-green)]' +
  '(https://hashscan.io/testnet/transaction/1798022284.518205818/message)';

function tmpDir(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apix-badge-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

const MAP = `${BASE_MAP}proof:\n  topic:\n    testnet: 0.0.11997790\n`;

describe('shields.io encoding', () => {
  it('percent-encodes spaces and the middle dot', () => {
    expect(shieldsSegment('verified · testnet')).toBe('verified%20%C2%B7%20testnet');
  });

  it('doubles "-" and "_", which shields.io reads as separators', () => {
    expect(shieldsSegment('pre-prod_net')).toBe('pre--prod__net');
    expect(shieldsBadgeUrl('APIX', 'a-b', 'green')).toBe('https://img.shields.io/badge/APIX-a--b-green');
  });

  it('encodes characters that would break the URL or the Markdown', () => {
    expect(shieldsSegment('a/b ?#()')).toBe('a%2Fb%20%3F%23()');
  });
});

describe('badgeFor', () => {
  it('a reproducible pass: APIX\'s own proof #1 gets the green badge, linked to its message', () => {
    const { proof, consensusTimestamp } = apixProof();
    const result = badgeFor({ proof, sequence: 1, consensusTimestamp, network: 'testnet' });
    expect(result.qualifies).toBe(true);
    if (!result.qualifies) return;
    expect(result.badge.markdown).toBe(APIX_MARKDOWN);
    expect(result.badge.message).toBe('verified · testnet');
    expect(result.badge.link).toBe('https://hashscan.io/testnet/transaction/1798022284.518205818/message');
    expect(result.badge.alt).toContain('2026-12-23');
  });

  it('a fail gets no badge, and says why', async () => {
    // DERIVED: the rewards-shop topic as it was before #2, with only #1 (fail, 1 blocker)
    const page = recorded('proof-topic-messages.json');
    page.messages = page.messages.slice(0, 1);
    const list = await listProofs(mirrorFor(shopRoutes(page)), SHOP_TOPIC);
    const { latest, result } = latestBadge(list, 'testnet');
    expect(latest.sequence).toBe(1);
    expect(result).toEqual({ qualifies: false, reason: expect.stringContaining('FAIL with 1 blocker(s)') });
    expect(formatBadgeResult(result)).toContain('No badge:');
  });

  it('a self-reported pass gets no badge (APIX-97), and says why', () => {
    // DERIVED: APIX's proof #1 as if published from a dirty tree
    const { proof, consensusTimestamp } = apixProof();
    const result = badgeFor({ proof: { ...proof, dirty: true, trust: 'self-reported' }, sequence: 1, consensusTimestamp, network: 'testnet' });
    expect(result.qualifies).toBe(false);
    if (result.qualifies) return;
    expect(result.reason).toContain('self-reported');
    expect(result.reason).toContain('nobody else can reproduce it');
  });

  it('an attested pass gets the badge', () => {
    const { proof, consensusTimestamp } = apixProof();
    expect(badgeFor({ proof: { ...proof, trust: 'attested' }, sequence: 1, consensusTimestamp, network: 'testnet' }).qualifies).toBe(true);
  });

  it('no badge for a network the chain was not checked on', () => {
    // APIX's recorded proof checked testnet only: no mainnet badge from it
    const { proof, consensusTimestamp } = apixProof();
    expect(proof.networks).toEqual(['testnet']);
    expect(badgeFor({ proof, sequence: 1, consensusTimestamp, network: 'mainnet' })).toEqual({
      qualifies: false, reason: expect.stringContaining('the chain was not checked on mainnet (it checked testnet)'),
    });
  });

  it('no badge for a pass whose chain check did not run at all', async () => {
    // DERIVED: APIX's proof #1 re-encoded with no network checked (it still validates)
    const page = apixPageWith(p => { p.networks = []; p.summary = { ...(p.summary as object), check: {} }; });
    const { result } = latestBadge(await listProofs(mirrorFor(apixRoutes(page)), APIX_TOPIC), 'testnet');
    expect(result).toEqual({ qualifies: false, reason: expect.stringContaining('the chain was not checked on testnet (it checked no network)') });
  });
});

describe('latestBadge (recorded topics)', () => {
  it('uses the latest proof: rewards-shop #2 (pass) after #1 (fail)', async () => {
    const list = await listProofs(mirrorFor(shopRoutes()), SHOP_TOPIC);
    const { latest, result } = latestBadge(list, 'testnet');
    expect(latest.sequence).toBe(2);
    expect(result.qualifies).toBe(true);
  });

  it('an invalid latest message gets no badge; an older pass is not used instead', async () => {
    // DERIVED: APIX's page plus a second message that is not a proof
    const page = recorded('metrics-apix-topic-messages.json');
    page.messages.push({ ...page.messages[0], sequence_number: 2, consensus_timestamp: '1798030000.000000001', message: b64('hello') });
    const { latest, result } = latestBadge(await listProofs(mirrorFor(apixRoutes(page)), APIX_TOPIC), 'testnet');
    expect(latest.sequence).toBe(2);
    expect(result).toEqual({ qualifies: false, reason: expect.stringContaining('not a valid APIX proof') });
  });

  it('a topic anyone can post to gets no badge', async () => {
    // DERIVED: APIX's topic with its submit key removed
    const info = { ...recorded('metrics-apix-topic.json'), submit_key: null };
    const mirror = mirrorFor([[new RegExp(`^/topics/${esc(APIX_TOPIC)}$`), info], apixRoutes()[1]]);
    const { result } = latestBadge(await listProofs(mirror, APIX_TOPIC), 'testnet');
    expect(result).toEqual({ qualifies: false, reason: expect.stringContaining('no submit key') });
  });

  it('a topic with no proof is a ProofError (the CLI exits 2)', async () => {
    // DERIVED: APIX's topic with no messages yet
    const empty = { messages: [], links: { next: null } };
    const list = await listProofs(mirrorFor(apixRoutes(empty)), APIX_TOPIC);
    expect(() => latestBadge(list, 'testnet')).toThrow(ProofError);
    expect(() => latestBadge(list, 'testnet')).toThrow(/has no proof yet/);
  });
});

describe('mergeBadgeBlock', () => {
  const block = (md: string, eol = '\n') => `${BADGE_BEGIN}${eol}${md}${eol}${BADGE_END}`;

  it('adds the block under the first heading, once; the rest is byte-identical', () => {
    const readme = '# My app\n\nSome text.\n\n## Install\n';
    const first = mergeBadgeBlock(readme, 'BADGE-1');
    expect(first.action).toBe('added');
    expect(first.content).toBe(`# My app\n\n${block('BADGE-1')}\n\nSome text.\n\n## Install\n`);
    // Removing the block and the blank line it brought gives back the original bytes
    expect(first.content.replace(`${block('BADGE-1')}\n\n`, '')).toBe(readme);

    const second = mergeBadgeBlock(first.content, 'BADGE-2');
    expect(second.action).toBe('replaced');
    expect(second.content).toBe(first.content.replace('BADGE-1', 'BADGE-2'));
    expect(second.content.split(BADGE_BEGIN)).toHaveLength(2);

    expect(mergeBadgeBlock(second.content, 'BADGE-2')).toEqual({ content: second.content, action: 'unchanged' });
  });

  it('replacing keeps every byte outside the markers, CRLF and trailing spaces included', () => {
    const readme = `# T\r\n\r\n${block('old', '\r\n')}  \r\ntext\twith tab\r\n\r\n`;
    const { content, action } = mergeBadgeBlock(readme, 'new');
    expect(action).toBe('replaced');
    expect(content).toBe(`# T\r\n\r\n${block('new', '\r\n')}  \r\ntext\twith tab\r\n\r\n`);
  });

  it('a README with no heading gets the block at the top', () => {
    const readme = 'Just text.\n';
    expect(mergeBadgeBlock(readme, 'B').content).toBe(`${block('B')}\n\nJust text.\n`);
  });

  it('skips "#" lines inside code fences and finds a setext heading', () => {
    const readme = '```\n# not a heading\n```\nTitle\n=====\nbody\n';
    expect(mergeBadgeBlock(readme, 'B').content).toBe(`\`\`\`\n# not a heading\n\`\`\`\nTitle\n=====\n\n${block('B')}\n\nbody\n`);
  });

  it('a heading on the last line without a newline', () => {
    expect(mergeBadgeBlock('# T', 'B').content).toBe(`# T\n\n${block('B')}\n`);
  });

  it('refuses a lone marker or two blocks instead of guessing', () => {
    expect(() => mergeBadgeBlock(`# T\n${BADGE_BEGIN}\nx\n`, 'B')).toThrow(ProofError);
    expect(() => mergeBadgeBlock(`${block('a')}\n${block('b')}\n`, 'B')).toThrow(/more than one/);
    expect(() => removeBadgeBlock(`# T\n${BADGE_END}\n`)).toThrow(ProofError);
  });

  it('removeBadgeBlock takes out exactly the markers and what is between them', () => {
    const before = '# T\r\n\r\n';
    const after = '\r\n\r\nSome text.  \r\n';
    const { content, action } = removeBadgeBlock(before + block('old', '\r\n') + after);
    expect(action).toBe('removed');
    expect(content).toBe(before + after);
    expect(removeBadgeBlock('# T\n\ntext\n')).toEqual({ content: '# T\n\ntext\n', action: 'unchanged' });
  });
});

describe('proofBadge (the command flow)', () => {
  it('reads the topic from apix.yaml, prints the badge, and with readme writes it once, then replaces it', async () => {
    const readme = '# apix\n\nAPIX verifies itself: [proofs](https://hashscan.io/testnet/topic/0.0.11997790).\n';
    const dir = tmpDir({ 'apix.yaml': MAP, 'README.md': readme });
    const mirror = () => mirrorFor(apixRoutes());

    const out = await proofBadge(dir, { mirror });
    expect(out.network).toBe('testnet');
    expect(out.exitCode).toBe(0);
    expect(out.result.qualifies && out.result.badge.markdown).toBe(APIX_MARKDOWN);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe(readme); // without --readme nothing is written

    const first = await proofBadge(dir, { mirror, readme: true });
    expect(first.readme).toEqual({ file: 'README.md', action: 'added' });
    const written = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
    expect(written).toBe(`# apix\n\n${BADGE_BEGIN}\n${APIX_MARKDOWN}\n${BADGE_END}\n\nAPIX verifies itself: [proofs](https://hashscan.io/testnet/topic/0.0.11997790).\n`);

    const again = await proofBadge(dir, { mirror, readme: true });
    expect(again.readme).toEqual({ file: 'README.md', action: 'unchanged' });
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe(written);
  });

  it('no badge with --readme: exit 1, the existing block is removed (markers included), every other byte kept', async () => {
    const readme = '# apix\n\nIntro.\n\n## Install\n';
    const dir = tmpDir({ 'apix.yaml': MAP, 'README.md': readme });
    const file = path.join(dir, 'README.md');

    // A passing proof first: the block goes in
    await proofBadge(dir, { mirror: () => mirrorFor(apixRoutes()), readme: true });
    const withBadge = fs.readFileSync(file, 'utf8');
    const begin = withBadge.indexOf(BADGE_BEGIN);
    const end = withBadge.indexOf(BADGE_END) + BADGE_END.length;
    expect(begin).toBeGreaterThan(0);

    // DERIVED: then the latest proof is self-reported: the block comes out
    const page = apixPageWith(p => { p.dirty = true; p.trust = 'self-reported'; });
    const out = await proofBadge(dir, { mirror: () => mirrorFor(apixRoutes(page)), readme: true });
    expect(out.exitCode).toBe(1);
    expect(out.readme).toEqual({ file: 'README.md', action: 'removed' });
    const removed = fs.readFileSync(file, 'utf8');
    expect(removed).toBe(withBadge.slice(0, begin) + withBadge.slice(end));
    expect(removed).not.toContain('apix:badge');
    expect(removed).not.toContain('img.shields.io');

    // Run again: nothing left to remove, the file is not touched
    const again = await proofBadge(dir, { mirror: () => mirrorFor(apixRoutes(page)), readme: true });
    expect(again.readme).toEqual({ file: 'README.md', action: 'unchanged' });
    expect(fs.readFileSync(file, 'utf8')).toBe(removed);
  });

  it('no badge without --readme: README.md is not read or written', async () => {
    const readme = `# apix\n\n${BADGE_BEGIN}\nold\n${BADGE_END}\n`;
    const dir = tmpDir({ 'apix.yaml': MAP, 'README.md': readme });
    const page = apixPageWith(p => { p.dirty = true; p.trust = 'self-reported'; });
    const out = await proofBadge(dir, { mirror: () => mirrorFor(apixRoutes(page)) });
    expect(out.exitCode).toBe(1);
    expect(out.readme).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe(readme);
  });

  it('no proof on the topic: a ProofError, so the CLI exits 2', async () => {
    const dir = tmpDir({ 'apix.yaml': MAP });
    const empty = { messages: [], links: { next: null } };
    await expect(proofBadge(dir, { mirror: () => mirrorFor(apixRoutes(empty)) })).rejects.toThrow(ProofError);
  });

  it('--topic needs --network; a map with no topic says what to do', async () => {
    const dir = tmpDir({ 'apix.yaml': BASE_MAP });
    await expect(proofBadge(dir, { topic: APIX_TOPIC })).rejects.toThrow(/also pass --network/);
    await expect(proofBadge(dir, {})).rejects.toThrow(/no proof topic/);
    await expect(proofBadge(dir, { topic: 'abc', network: 'testnet' })).rejects.toThrow(/topic id like/);
  });

  it('--readme without a README.md refuses before reading anything', async () => {
    const dir = tmpDir({ 'apix.yaml': MAP });
    const mirror = jest.fn();
    await expect(proofBadge(dir, { readme: true, mirror })).rejects.toThrow(/no README.md/);
    expect(mirror).not.toHaveBeenCalled();
  });
});
