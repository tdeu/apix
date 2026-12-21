// Reading proofs and the registry back from the mirror node.
//
// The envelopes are RECORDED mirror responses (public data, testnet topic
// 0.0.11024184 from APIX's own testnet proof, see docs/TESTNET_PROOF.md).
// That topic holds plain-text messages, not proofs, so the proof and registry
// cases below swap in TEST PAYLOADS built here (labelled TEST_PAYLOAD). They
// are to be replaced by real recordings of the APIX registry and a project
// topic once those exist on testnet (APIX-45 Phase 4).

import * as fs from 'fs';
import * as path from 'path';
import { MirrorClient, FetchLike } from '../../adapters/hedera/mirror';
import { runVerify } from '../../verify';
import { project, respond, MAP, matchingAdapter, KEY, OTHER_KEY } from '../../verify/__fixtures__/chain';
import { buildProof, encodeProof, buildRegisterMessage } from '../format';
import { listProofs, listRegistry, readTopicMessages, readTopicInfo, topicFlags } from '../read';
import { ProofError } from '../git';

const FIX = path.join(__dirname, '..', '..', 'adapters', 'hedera', '__fixtures__');
const recorded = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const TOPIC = '0.0.11024184';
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

/** The recorded page, with each message's bytes replaced by a TEST_PAYLOAD */
function withPayloads(payloads: string[]) {
  const page = recorded('topic-messages-page1.json');
  const template = page.messages[0];
  return {
    messages: payloads.map((TEST_PAYLOAD, i) => ({ ...template, sequence_number: i + 1, message: b64(TEST_PAYLOAD) })),
    links: { next: null },
  };
}

/** The recorded topic, as a proof topic would be: memo apix-proof:v1:shop, operator submit key, no admin key */
const proofTopicInfo = (over: Record<string, unknown> = {}) => ({ ...recorded('topic-info.json'), memo: 'apix-proof:v1:shop', submit_key: KEY, ...over });

describe('readTopicMessages (recorded responses)', () => {
  it('decodes the recorded messages and follows links.next across pages', async () => {
    const mirror = mirrorFor([
      [/messages\?.*timestamp=gt/, recorded('topic-messages-page2.json')],
      [/\/topics\/0\.0\.11024184\/messages\?/, recorded('topic-messages-page1.json')],
    ]);
    const { messages, truncated } = await readTopicMessages(mirror, TOPIC);
    expect(truncated).toBe(false);
    expect(messages.map(m => m.text)).toEqual(['APIX testnet proof: message 1', 'APIX testnet proof: message 2']);
    expect(messages[0]).toMatchObject({ sequence: 1, consensusTimestamp: '1791984298.930227104', payer: '0.0.10780747' });
  });

  it('is an error when the mirror cannot be read, never an empty list', async () => {
    const mirror = mirrorFor([[/.*/, () => Promise.resolve(respond(500, {}))]]);
    await expect(readTopicMessages(mirror, TOPIC)).rejects.toThrow(/Could not read topic/);
  });

  it('is a clear error for an unknown topic', async () => {
    await expect(readTopicMessages(mirrorFor([]), '0.0.1')).rejects.toThrow(ProofError);
  });
});

describe('readTopicInfo (recorded response)', () => {
  it('reads the memo and keys', async () => {
    const info = await readTopicInfo(mirrorFor([[/^\/topics\/0\.0\.11024184$/, recorded('topic-info.json')]]), TOPIC);
    expect(info).toMatchObject({ topicId: TOPIC, memo: 'APIX testnet proof', deleted: false });
    expect(info.adminKey.kind).toBe('none');
    expect(info.submitKey.kind).toBe('none');
    // That topic predates APIX-92: open, and not an APIX proof topic. Both are flagged.
    const flags = topicFlags(info);
    expect(flags.join('\n')).toMatch(/no submit key/);
    expect(flags.join('\n')).toMatch(/not "apix-proof:v1:<project>"/);
  });
});

describe('listProofs', () => {
  it('validates proofs and lists invalid messages as invalid, with the reason', async () => {
    const verify = await runVerify(project({ 'apix.yaml': MAP }), { network: 'testnet', adapter: matchingAdapter() });
    const proof = encodeProof(buildProof(verify, { apixVersion: '2.3.0', project: 'shop', commit: 'b'.repeat(40), dirty: false, mapBytes: Buffer.from(MAP) }));
    const mirror = mirrorFor([
      [/^\/topics\/0\.0\.11024184$/, proofTopicInfo()],
      [/\/messages\?/, withPayloads([proof, 'APIX testnet proof: message 1', '{"p":"apix-proof","v":1}'])],
    ]);
    const list = await listProofs(mirror, TOPIC);
    expect(list.flags).toEqual([]);
    expect(list.proofs).toHaveLength(3); // nothing dropped
    expect(list.proofs[0].parsed.valid).toBe(true);
    if (list.proofs[0].parsed.valid) expect(list.proofs[0].parsed.value.result).toBe('pass');
    expect(list.proofs[1].parsed).toEqual({ valid: false, reason: 'not JSON' });
    expect(list.proofs[2].parsed.valid).toBe(false);
  });

  it('lists a chunked message as invalid', async () => {
    const page = withPayloads(['{}']);
    page.messages[0].chunk_info = { ...page.messages[0].chunk_info, number: 1, total: 2 };
    const list = await listProofs(mirrorFor([[/^\/topics\/[\d.]+$/, proofTopicInfo()], [/\/messages\?/, page]]), TOPIC);
    expect(list.proofs[0].parsed).toEqual({ valid: false, reason: expect.stringMatching(/chunk 1 of 2/) });
  });

  it('flags a topic with an admin key (mutable)', async () => {
    const list = await listProofs(mirrorFor([[/^\/topics\/[\d.]+$/, proofTopicInfo({ admin_key: KEY })], [/\/messages\?/, withPayloads([])]]), TOPIC);
    expect(list.flags.join()).toMatch(/admin key/);
  });
});

describe('listRegistry', () => {
  const PAYER = '0.0.10780747'; // the payer in the recorded envelope
  const registryPage = withPayloads([
    buildRegisterMessage('0.0.700', 'shop'),
    buildRegisterMessage('0.0.701', 'impostor'),
    '{"p":"hcs-2","op":"register","t_id":"0.0.702","m":"not-apix"}',
    'garbage',
  ]);

  it('lists every entry with its paying account, and flags a submit key that is not the payer\'s', async () => {
    const mirror = mirrorFor([
      [/^\/topics\/0\.0\.9\/messages\?/, registryPage],
      [/^\/topics\/0\.0\.700$/, proofTopicInfo({ topic_id: '0.0.700' })],
      [/^\/topics\/0\.0\.701$/, proofTopicInfo({ topic_id: '0.0.701', memo: 'apix-proof:v1:impostor', submit_key: OTHER_KEY })],
      [new RegExp(`^/accounts/${PAYER.replace(/\./g, '\\.')}$`), { account: PAYER, key: KEY }],
    ]);
    const list = await listRegistry(mirror, '0.0.9');
    expect(list.entries).toHaveLength(4);
    const [shop, impostor, notApix, garbage] = list.entries;
    expect(shop).toMatchObject({ valid: true, topicId: '0.0.700', project: 'shop', payer: PAYER, flags: [] });
    expect(impostor).toMatchObject({ valid: true, project: 'impostor' });
    if (impostor.valid) expect(impostor.flags.join()).toMatch(/not the key of 0\.0\.10780747/);
    expect(notApix).toMatchObject({ valid: false, reason: expect.stringMatching(/apix:<project>/) });
    expect(garbage).toMatchObject({ valid: false, reason: 'not JSON' });
  });

  it('flags a project topic it cannot read, never passes it', async () => {
    const mirror = mirrorFor([
      [/^\/topics\/0\.0\.9\/messages\?/, withPayloads([buildRegisterMessage('0.0.700', 'shop')])],
      [/^\/topics\/0\.0\.700$/, () => Promise.resolve(respond(500, {}))],
    ]);
    const [entry] = (await listRegistry(mirror, '0.0.9')).entries;
    expect(entry.valid).toBe(true);
    if (entry.valid) expect(entry.flags.join()).toMatch(/could not read topic 0\.0\.700/);
  });

  it('flags a memo that names another project', async () => {
    const mirror = mirrorFor([
      [/^\/topics\/0\.0\.9\/messages\?/, withPayloads([buildRegisterMessage('0.0.700', 'shop')])],
      [/^\/topics\/0\.0\.700$/, proofTopicInfo({ memo: 'apix-proof:v1:other' })],
      [/^\/accounts\//, { key: KEY }],
    ]);
    const [entry] = (await listRegistry(mirror, '0.0.9')).entries;
    if (entry.valid) expect(entry.flags.join()).toMatch(/names "other", not "shop"/);
  });
});
