// Reading proofs and the registry back from the mirror node.
//
// Every envelope here is a RECORDED mirror response (public testnet data):
// - topic 0.0.11024184: APIX's own plain-text testnet proof (docs/TESTNET_PROOF.md),
//   used for paging and for flagging a topic that is not a proof topic;
// - topic 0.0.11969875: the rewards-shop proof topic, with its two real proofs
//   (#1 fail at ba4e397, #2 pass at 4434411), recorded in APIX-45 Phase 4;
// - topic 0.0.11969806: the APIX testnet registry, with the rewards-shop entry;
// - account 0.0.10780747: the account that paid for both (public key only).
// The negative cases (malformed bytes, a chunked message, an impostor entry, a
// mutable topic) cannot exist on testnet without publishing junk, so they are
// DERIVED from those recordings, one field changed, and labelled DERIVED.

import * as fs from 'fs';
import * as path from 'path';
import { MirrorClient, FetchLike } from '../../adapters/hedera/mirror';
import { respond, OTHER_KEY } from '../../verify/__fixtures__/chain';
import { buildRegisterMessage } from '../format';
import { listProofs, listRegistry, readTopicMessages, readTopicInfo, topicFlags } from '../read';
import { ProofError } from '../git';

const FIX = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const recorded = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const TOPIC = '0.0.11024184';
const PROOF_TOPIC = '0.0.11969875';
const REGISTRY = '0.0.11969806';
const OPERATOR = '0.0.10780747';
const esc = (id: string) => id.replace(/\./g, '\\.');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** Routes by path (query ignored except the paging cursor); first match wins */
function mirrorFor(routes: Array<[RegExp, unknown | (() => ReturnType<FetchLike>)]>): MirrorClient {
  const fetchImpl: FetchLike = async url => {
    const rel = url.replace(/^https?:\/\/[^/]+\/api\/v1/, '');
    for (const [re, body] of routes) if (re.test(rel)) return typeof body === 'function' ? (body as () => ReturnType<FetchLike>)() : respond(200, body);
    return respond(404, {});
  };
  return new MirrorClient({ network: 'testnet', fetchImpl, sleep: async () => {}, maxRetries: 0 });
}

/** The recorded routes for the rewards-shop topic, the registry and the operator account */
const recordedRoutes = (): Array<[RegExp, unknown]> => [
  [new RegExp(`^/topics/${esc(PROOF_TOPIC)}$`), recorded('proof-topic-info.json')],
  [new RegExp(`^/topics/${esc(PROOF_TOPIC)}/messages\\?`), recorded('proof-topic-messages.json')],
  [new RegExp(`^/topics/${esc(REGISTRY)}$`), recorded('registry-topic-info.json')],
  [new RegExp(`^/topics/${esc(REGISTRY)}/messages\\?`), recorded('registry-topic-messages.json')],
  [new RegExp(`^/accounts/${esc(OPERATOR)}$`), recorded('account-operator.json')],
];

/** DERIVED: the recorded page plus extra messages, each a copy of the last recorded envelope with other bytes */
function withExtra(file: string, texts: string[]) {
  const page = recorded(file);
  const last = page.messages[page.messages.length - 1];
  texts.forEach((text, i) => page.messages.push({ ...last, sequence_number: last.sequence_number + i + 1, message: b64(text) }));
  return page;
}

describe('readTopicMessages (recorded responses)', () => {
  it('decodes the recorded messages and follows links.next across pages', async () => {
    const mirror = mirrorFor([
      [/messages\?.*timestamp=gt/, recorded('topic-messages-page2.json')],
      [/\/topics\/0\.0\.11024184\/messages\?/, recorded('topic-messages-page1.json')],
    ]);
    const { messages, truncated } = await readTopicMessages(mirror, TOPIC);
    expect(truncated).toBe(false);
    expect(messages.map(m => m.text)).toEqual(['APIX testnet proof: message 1', 'APIX testnet proof: message 2']);
    expect(messages[0]).toMatchObject({ sequence: 1, consensusTimestamp: '1791984298.930227104', payer: OPERATOR });
  });

  it('is an error when the mirror cannot be read, never an empty list', async () => {
    const mirror = mirrorFor([[/.*/, () => Promise.resolve(respond(500, {}))]]);
    await expect(readTopicMessages(mirror, TOPIC)).rejects.toThrow(/Could not read topic/);
  });

  it('is a clear error for an unknown topic', async () => {
    await expect(readTopicMessages(mirrorFor([]), '0.0.1')).rejects.toThrow(ProofError);
  });
});

describe('readTopicInfo (recorded responses)', () => {
  it('flags a topic that is not a proof topic', async () => {
    const info = await readTopicInfo(mirrorFor([[/^\/topics\/0\.0\.11024184$/, recorded('topic-info.json')]]), TOPIC);
    expect(info).toMatchObject({ topicId: TOPIC, memo: 'APIX testnet proof', deleted: false });
    expect(info.adminKey.kind).toBe('none');
    expect(info.submitKey.kind).toBe('none');
    // That topic predates APIX-92: open, and not an APIX proof topic. Both are flagged.
    const flags = topicFlags(info);
    expect(flags.join('\n')).toMatch(/no submit key/);
    expect(flags.join('\n')).toMatch(/not "apix-proof:v1:<project>"/);
  });

  it('reads the real proof topic as apix init made it: memo, operator submit key, no admin key, no flags', async () => {
    const info = await readTopicInfo(mirrorFor(recordedRoutes()), PROOF_TOPIC);
    expect(info).toMatchObject({ topicId: PROOF_TOPIC, memo: 'apix-proof:v1:rewards-shop', deleted: false });
    expect(info.adminKey.kind).toBe('none');
    expect(info.submitKey.kind).not.toBe('none');
    expect(topicFlags(info, 'rewards-shop')).toEqual([]);
    expect(topicFlags(info, 'other').join()).toMatch(/names "rewards-shop", not "other"/);
  });

  it('reads the real registry as HCS-2 indexed, open to anyone, immutable', async () => {
    const info = await readTopicInfo(mirrorFor(recordedRoutes()), REGISTRY);
    expect(info).toMatchObject({ topicId: REGISTRY, memo: 'hcs-2:0:86400', deleted: false });
    expect(info.submitKey.kind).toBe('none');
    expect(info.adminKey.kind).toBe('none');
  });
});

describe('listProofs (recorded rewards-shop topic)', () => {
  it('lists both real proofs, fail then pass, with no flags', async () => {
    const list = await listProofs(mirrorFor(recordedRoutes()), PROOF_TOPIC);
    expect(list.flags).toEqual([]);
    expect(list.truncated).toBe(false);
    expect(list.proofs.map(p => p.parsed.valid)).toEqual([true, true]);
    const [first, second] = list.proofs.map(p => (p.parsed.valid ? p.parsed.value : undefined));
    expect(first).toMatchObject({ project: 'rewards-shop', result: 'fail', trust: 'reproducible', commit: 'ba4e3977fbb3be5916679a976701763f2cec8a03', networks: ['testnet'] });
    expect(first?.summary.scan.blocker).toBe(1);
    expect(second).toMatchObject({ project: 'rewards-shop', result: 'pass', trust: 'reproducible', commit: '44344115a56829418685e26aef195f277669ea90', repo: 'https://github.com/tdeu/rewards-shop-demo' });
    expect(second?.findings).toBe('sha256:c9be75b23771bd4952fb161b6dd6e993d69002bf0823bd034b16e10a91486ce7');
    expect(first?.map).toBe(second?.map); // the map did not change between the two commits
    expect(list.proofs[1]).toMatchObject({ sequence: 2, payer: OPERATOR, consensusTimestamp: '1797935351.116993545' });
  });

  it('lists invalid messages as invalid, with the reason, and drops nothing (DERIVED)', async () => {
    const real = recorded('proof-topic-messages.json');
    const truncatedProof = Buffer.from(real.messages[1].message, 'base64').toString().slice(0, 60);
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/topics/${esc(PROOF_TOPIC)}/messages\\?`), withExtra('proof-topic-messages.json', ['APIX testnet proof: message 1', '{"p":"apix-proof","v":1}', truncatedProof])]);
    const list = await listProofs(mirrorFor(routes), PROOF_TOPIC);
    expect(list.proofs).toHaveLength(5);
    expect(list.proofs.slice(0, 2).every(p => p.parsed.valid)).toBe(true);
    expect(list.proofs[2].parsed).toEqual({ valid: false, reason: 'not JSON' });
    expect(list.proofs[3].parsed.valid).toBe(false);
    expect(list.proofs[4].parsed).toEqual({ valid: false, reason: 'not JSON' });
  });

  it('lists a chunked message as invalid (DERIVED)', async () => {
    const page = recorded('proof-topic-messages.json');
    page.messages[0].chunk_info = { ...page.messages[0].chunk_info, number: 1, total: 2 };
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/topics/${esc(PROOF_TOPIC)}/messages\\?`), page]);
    const list = await listProofs(mirrorFor(routes), PROOF_TOPIC);
    expect(list.proofs[0].parsed).toEqual({ valid: false, reason: expect.stringMatching(/chunk 1 of 2/) });
    expect(list.proofs[1].parsed.valid).toBe(true);
  });

  it('flags a topic with an admin key (mutable) (DERIVED)', async () => {
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/topics/${esc(PROOF_TOPIC)}$`), { ...recorded('proof-topic-info.json'), admin_key: OTHER_KEY }]);
    const list = await listProofs(mirrorFor(routes), PROOF_TOPIC);
    expect(list.flags.join()).toMatch(/admin key/);
  });
});

describe('listRegistry (recorded registry)', () => {
  it('lists the real rewards-shop entry with its paying account, and no flags: the topic\'s submit key is the payer\'s', async () => {
    const list = await listRegistry(mirrorFor(recordedRoutes()), REGISTRY);
    expect(list.truncated).toBe(false);
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]).toMatchObject({ valid: true, topicId: PROOF_TOPIC, project: 'rewards-shop', payer: OPERATOR, flags: [] });
  });

  it('flags an impostor whose submit key is not the payer\'s, and lists malformed entries as invalid (DERIVED)', async () => {
    const routes = recordedRoutes();
    routes.unshift(
      [new RegExp(`^/topics/${esc(REGISTRY)}/messages\\?`), withExtra('registry-topic-messages.json', [
        buildRegisterMessage('0.0.701', 'impostor'),
        '{"p":"hcs-2","op":"register","t_id":"0.0.702","m":"not-apix"}',
        'garbage',
      ])],
      [/^\/topics\/0\.0\.701$/, { ...recorded('proof-topic-info.json'), topic_id: '0.0.701', memo: 'apix-proof:v1:impostor', submit_key: OTHER_KEY }],
    );
    const list = await listRegistry(mirrorFor(routes), REGISTRY);
    expect(list.entries).toHaveLength(4);
    const [real, impostor, notApix, garbage] = list.entries;
    expect(real).toMatchObject({ valid: true, project: 'rewards-shop', flags: [] });
    expect(impostor).toMatchObject({ valid: true, project: 'impostor', payer: OPERATOR });
    if (impostor.valid) expect(impostor.flags.join()).toMatch(/not the key of 0\.0\.10780747/);
    expect(notApix).toMatchObject({ valid: false, reason: expect.stringMatching(/apix:<project>/) });
    expect(garbage).toMatchObject({ valid: false, reason: 'not JSON' });
  });

  it('flags a project topic it cannot read, never passes it', async () => {
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/topics/${esc(PROOF_TOPIC)}$`), () => Promise.resolve(respond(500, {}))]);
    const [entry] = (await listRegistry(mirrorFor(routes), REGISTRY)).entries;
    expect(entry.valid).toBe(true);
    if (entry.valid) expect(entry.flags.join()).toMatch(/could not read topic 0\.0\.11969875/);
  });

  it('flags a memo that names another project (DERIVED)', async () => {
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/topics/${esc(PROOF_TOPIC)}$`), { ...recorded('proof-topic-info.json'), memo: 'apix-proof:v1:other' }]);
    const [entry] = (await listRegistry(mirrorFor(routes), REGISTRY)).entries;
    if (entry.valid) expect(entry.flags.join()).toMatch(/names "other", not "rewards-shop"/);
  });

  it('flags a registering account it cannot read', async () => {
    const routes = recordedRoutes();
    routes.unshift([new RegExp(`^/accounts/${esc(OPERATOR)}$`), () => Promise.resolve(respond(500, {}))]);
    const [entry] = (await listRegistry(mirrorFor(routes), REGISTRY)).entries;
    if (entry.valid) expect(entry.flags.join()).toMatch(/could not read the registering account 0\.0\.10780747/);
  });
});
