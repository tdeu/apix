// src/attest/read.ts
//
// Read proofs and the registry back from the mirror node (public GETs, no
// keys). Every message is listed: one that does not decode or validate is
// listed as invalid with the reason, never dropped. A read that fails is an
// error, never an empty list.

import { MirrorClient } from '../adapters/hedera/mirror';
import { normaliseMirrorKey, MirrorKey } from '../adapters/hedera/keys';
import { NormalisedKey } from '../chain/adapter';
import { parseProof, parseRegister, Parsed, ProofMessage, PROOF_MEMO_PREFIX, REGISTRY_ENTRY_PREFIX } from './format';
import { ProofError } from './git';

export interface TopicMessage {
  sequence: number;
  consensusTimestamp: string;
  /** The account that paid for the message (not necessarily the signer of the submit key) */
  payer: string;
  /** The message bytes decoded as UTF-8 */
  text: string;
  /** Set when the message is one chunk of several */
  chunk?: { number: number; total: number };
}

export interface TopicInfo {
  topicId: string;
  memo: string;
  adminKey: NormalisedKey;
  submitKey: NormalisedKey;
  deleted: boolean;
}

interface MirrorMessage {
  sequence_number: number;
  consensus_timestamp: string;
  payer_account_id: string;
  message: string;
  chunk_info?: { number?: number; total?: number } | null;
}

/** The path part of a mirror `links.next` (which carries the /api/v1 prefix our base URL already has) */
function nextPath(next: string | null | undefined): string | null {
  if (!next) return null;
  return next.replace(/^https?:\/\/[^/]+/, '').replace(/^\/api\/v1(?=\/)/, '');
}

/** Every message of a topic, oldest first, following the mirror's pages (at most maxPages × 100). */
export async function readTopicMessages(mirror: MirrorClient, topicId: string, maxPages = 50): Promise<{ messages: TopicMessage[]; truncated: boolean }> {
  const messages: TopicMessage[] = [];
  let path: string | null = `/topics/${topicId}/messages?limit=100&order=asc`;
  for (let page = 0; path; page++) {
    if (page === maxPages) return { messages, truncated: true };
    const result = await mirror.get<{ messages?: MirrorMessage[]; links?: { next?: string | null } }>(path);
    if (result.state === 'not-found') throw new ProofError(`Topic ${topicId} was not found on the mirror node.`);
    if (result.state === 'error') throw new Error(`Could not read topic ${topicId}: ${result.reason}`);
    for (const m of result.body.messages ?? []) {
      const total = m.chunk_info?.total ?? 1;
      messages.push({
        sequence: m.sequence_number,
        consensusTimestamp: m.consensus_timestamp,
        payer: m.payer_account_id,
        text: Buffer.from(m.message ?? '', 'base64').toString('utf8'),
        ...(total > 1 ? { chunk: { number: m.chunk_info?.number ?? 0, total } } : {}),
      });
    }
    path = nextPath(result.body.links?.next);
  }
  return { messages, truncated: false };
}

/** A topic's memo and keys */
export async function readTopicInfo(mirror: MirrorClient, topicId: string): Promise<TopicInfo> {
  const result = await mirror.get<{ topic_id: string; memo?: string; admin_key?: MirrorKey | null; submit_key?: MirrorKey | null; deleted?: boolean }>(`/topics/${topicId}`);
  if (result.state === 'not-found') throw new ProofError(`Topic ${topicId} was not found on the mirror node.`);
  if (result.state === 'error') throw new Error(`Could not read topic ${topicId}: ${result.reason}`);
  return {
    topicId: result.body.topic_id ?? topicId,
    memo: result.body.memo ?? '',
    adminKey: normaliseMirrorKey(result.body.admin_key),
    submitKey: normaliseMirrorKey(result.body.submit_key),
    deleted: result.body.deleted === true,
  };
}

/** An account's key, from the mirror node */
export async function readAccountKey(mirror: MirrorClient, accountId: string): Promise<NormalisedKey> {
  const result = await mirror.get<{ key?: MirrorKey | null }>(`/accounts/${accountId}`);
  if (result.state === 'not-found') throw new ProofError(`Account ${accountId} was not found on the mirror node.`);
  if (result.state === 'error') throw new Error(`Could not read account ${accountId}: ${result.reason}`);
  return normaliseMirrorKey(result.body.key);
}

export function sameKey(a: NormalisedKey, b: NormalisedKey): boolean {
  const sorted = (xs: string[]) => [...xs].sort().join(',');
  return a.kind === b.kind && (a.threshold ?? 0) === (b.threshold ?? 0) &&
    sorted(a.publicKeys) === sorted(b.publicKeys) && sorted(a.contractIds) === sorted(b.contractIds);
}

/** What a reader should know about a project topic before trusting what is on it */
export function topicFlags(topic: TopicInfo, project?: string): string[] {
  const flags: string[] = [];
  if (topic.deleted) flags.push('the topic is deleted');
  if (topic.submitKey.kind === 'none') flags.push('the topic has no submit key: anyone can post to it, so its messages prove nothing about who sent them');
  if (topic.adminKey.kind !== 'none') flags.push('the topic has an admin key: its keys can be changed or the topic deleted');
  if (!topic.memo.startsWith(PROOF_MEMO_PREFIX)) flags.push(`the topic memo is "${topic.memo}", not "${PROOF_MEMO_PREFIX}<project>"`);
  else if (project !== undefined && topic.memo !== PROOF_MEMO_PREFIX + project) flags.push(`the topic memo names "${topic.memo.slice(PROOF_MEMO_PREFIX.length)}", not "${project}"`);
  return flags;
}

function invalidChunk(m: TopicMessage): { valid: false; reason: string } | null {
  return m.chunk ? { valid: false, reason: `chunk ${m.chunk.number} of ${m.chunk.total}: an APIX message is always a single chunk` } : null;
}

export interface ListedProof {
  sequence: number;
  consensusTimestamp: string;
  payer: string;
  parsed: Parsed<ProofMessage>;
}

export interface ProofList {
  topic: TopicInfo;
  flags: string[];
  proofs: ListedProof[];
  truncated: boolean;
}

/** A project topic's proofs, oldest first; invalid messages are listed with the reason */
export async function listProofs(mirror: MirrorClient, topicId: string): Promise<ProofList> {
  const topic = await readTopicInfo(mirror, topicId);
  const { messages, truncated } = await readTopicMessages(mirror, topicId);
  return {
    topic,
    flags: topicFlags(topic),
    proofs: messages.map(m => ({
      sequence: m.sequence,
      consensusTimestamp: m.consensusTimestamp,
      payer: m.payer,
      parsed: invalidChunk(m) ?? parseProof(m.text),
    })),
    truncated,
  };
}

export type RegistryEntry = {
  sequence: number;
  consensusTimestamp: string;
  /** The account that paid for the register message: registry entries are self-claimed */
  payer: string;
} & (
  | { valid: true; topicId: string; project: string; flags: string[] }
  | { valid: false; reason: string }
);

export interface RegistryList {
  registryId: string;
  entries: RegistryEntry[];
  truncated: boolean;
}

/**
 * The registry's projects. Anyone can register (the registry has no submit
 * key), so each entry is checked against its project topic: a topic whose
 * submit key is not the paying account's key, or that anyone can post to, is
 * flagged. A topic or account that cannot be read is flagged, never passed.
 */
export async function listRegistry(mirror: MirrorClient, registryId: string, options: { checkTopics?: boolean } = {}): Promise<RegistryList> {
  const { messages, truncated } = await readTopicMessages(mirror, registryId);
  const entries: RegistryEntry[] = [];
  for (const m of messages) {
    const base = { sequence: m.sequence, consensusTimestamp: m.consensusTimestamp, payer: m.payer };
    const bad = invalidChunk(m);
    if (bad) { entries.push({ ...base, ...bad }); continue; }
    const parsed = parseRegister(m.text);
    if (!parsed.valid) { entries.push({ ...base, valid: false, reason: parsed.reason }); continue; }
    const label = parsed.value.m ?? '';
    if (!label.startsWith(REGISTRY_ENTRY_PREFIX) || label.length === REGISTRY_ENTRY_PREFIX.length) {
      entries.push({ ...base, valid: false, reason: `m is "${label}", not "${REGISTRY_ENTRY_PREFIX}<project>"` });
      continue;
    }
    const project = label.slice(REGISTRY_ENTRY_PREFIX.length);
    const flags = options.checkTopics === false ? [] : await entryFlags(mirror, parsed.value.t_id, project, m.payer);
    entries.push({ ...base, valid: true, topicId: parsed.value.t_id, project, flags });
  }
  return { registryId, entries, truncated };
}

async function entryFlags(mirror: MirrorClient, topicId: string, project: string, payer: string): Promise<string[]> {
  let topic: TopicInfo;
  try {
    topic = await readTopicInfo(mirror, topicId);
  } catch (error) {
    return [`could not read topic ${topicId}: ${(error as Error).message}`];
  }
  const flags = topicFlags(topic, project);
  if (topic.submitKey.kind !== 'none') {
    try {
      const payerKey = await readAccountKey(mirror, payer);
      if (!sameKey(payerKey, topic.submitKey)) flags.push(`the topic's submit key is not the key of ${payer}, the account that registered it`);
    } catch (error) {
      flags.push(`could not read the registering account ${payer}: ${(error as Error).message}`);
    }
  }
  return flags;
}
