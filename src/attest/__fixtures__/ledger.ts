// src/attest/__fixtures__/ledger.ts
//
// Test doubles for the proof commands. Nothing here touches the network:
// - a temporary git repository (local `git` only);
// - an in-memory ledger: the stub transport writes to it, and a fake mirror
//   node serves it back, so the mirror confirmations run for real.

import { execFileSync } from 'child_process';
import { MirrorClient, FetchLike, mirrorTxId } from '../../adapters/hedera/mirror';
import { NetworkName } from '../../map/schema';
import { HcsTransport, TransportFactory } from '../publish';
import { project, respond, KEY } from '../../verify/__fixtures__/chain';

export { project, respond, KEY };

/** The operator's public key in the fake ledger (same as the chain fixture's svc key) */
export const OPERATOR = '0.0.5';

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=apix-test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A git repository with `files` committed */
export function gitRepo(files: Record<string, string>): string {
  const dir = project(files);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

interface LedgerTopic { memo: string; open: boolean; messages: Array<{ text: string; payer: string; consensus: string }> }

export class Ledger {
  topics = new Map<string, LedgerTopic>();
  transactions = new Map<string, { result: string; consensus: string }>();
  private nextEntity = 9000;
  private clock = 1800000000;
  /** Set to make the mirror never show transactions (an unconfirmed write) */
  hideTransactions = false;
  /** Set to make the mirror show different content from what was sent */
  tamper = false;

  private tick(): string {
    this.clock += 1;
    return `${this.clock}.000000001`;
  }

  private txId(): string {
    return `${OPERATOR}@${this.clock + 1}.000000000`;
  }

  createTopic(memo: string, open: boolean): { topicId: string; transactionId: string } {
    const topicId = `0.0.${this.nextEntity++}`;
    const transactionId = this.txId();
    this.topics.set(topicId, { memo, open, messages: [] });
    this.transactions.set(mirrorTxId(transactionId), { result: 'SUCCESS', consensus: this.tick() });
    return { topicId, transactionId };
  }

  submit(topicId: string, text: string, payer = OPERATOR): { transactionId: string; sequenceNumber: number } {
    const topic = this.topics.get(topicId);
    if (!topic) throw new Error(`INVALID_TOPIC_ID ${topicId}`);
    const transactionId = this.txId();
    const consensus = this.tick();
    topic.messages.push({ text, payer, consensus });
    this.transactions.set(mirrorTxId(transactionId), { result: 'SUCCESS', consensus });
    return { transactionId, sequenceNumber: topic.messages.length };
  }

  private record(topicId: string, seq: number) {
    const m = this.topics.get(topicId)!.messages[seq - 1];
    const text = this.tamper ? m.text + ' ' : m.text;
    return {
      chunk_info: { number: 1, total: 1 }, consensus_timestamp: m.consensus,
      message: Buffer.from(text, 'utf8').toString('base64'), payer_account_id: m.payer,
      sequence_number: seq, topic_id: topicId,
    };
  }

  /** The fake mirror node's fetch */
  fetch: FetchLike = async (url: string) => {
    const path = url.replace(/^https?:\/\/[^/]+\/api\/v1/, '').replace(/\?.*$/, '');
    let m: RegExpExecArray | null;
    if ((m = /^\/transactions\/(.+)$/.exec(path))) {
      const tx = this.hideTransactions ? undefined : this.transactions.get(m[1]);
      return tx ? respond(200, { transactions: [{ nonce: 0, result: tx.result, consensus_timestamp: tx.consensus }] }) : respond(404, {});
    }
    if ((m = /^\/topics\/([\d.]+)\/messages\/(\d+)$/.exec(path))) {
      const topic = this.topics.get(m[1]);
      return topic && topic.messages.length >= Number(m[2]) ? respond(200, this.record(m[1], Number(m[2]))) : respond(404, {});
    }
    if ((m = /^\/topics\/([\d.]+)\/messages$/.exec(path))) {
      const topic = this.topics.get(m[1]);
      if (!topic) return respond(404, {});
      return respond(200, { messages: topic.messages.map((_, i) => this.record(m![1], i + 1)), links: { next: null } });
    }
    if ((m = /^\/topics\/([\d.]+)$/.exec(path))) {
      const topic = this.topics.get(m[1]);
      return topic ? respond(200, { topic_id: m[1], memo: topic.memo, admin_key: null, submit_key: topic.open ? null : KEY, deleted: false }) : respond(404, {});
    }
    if ((m = /^\/accounts\/([\d.]+)$/.exec(path))) return respond(200, { account: m[1], key: KEY });
    return respond(404, {});
  };

  mirror(network: NetworkName = 'testnet'): MirrorClient {
    return new MirrorClient({ network, fetchImpl: this.fetch, sleep: async () => {}, maxRetries: 0 });
  }
}

/** A transport that writes to the ledger and records each call */
export function stubTransport(ledger: Ledger): TransportFactory & { calls: Array<{ op: string; args: unknown }>; opened: number } {
  const calls: Array<{ op: string; args: unknown }> = [];
  const factory = (async (network: NetworkName): Promise<HcsTransport> => {
    factory.opened++;
    return {
      network,
      async createTopic(args) { calls.push({ op: 'createTopic', args }); return ledger.createTopic(args.memo, args.open); },
      async submitMessage(args) { calls.push({ op: 'submitMessage', args }); return ledger.submit(args.topicId, args.message); },
      close() {},
    };
  }) as TransportFactory & { calls: typeof calls; opened: number };
  factory.calls = calls;
  factory.opened = 0;
  return factory;
}
