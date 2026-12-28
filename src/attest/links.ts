// src/attest/links.ts
//
// HashScan URLs for what the proof commands write and read. Routes checked
// against HashScan's router (hiero-ledger/hiero-mirror-node-explorer,
// _frontend/src/router.ts): /:network/topic/:topicId and
// /:network/transaction/:transactionLoc, where transactionLoc may be a
// consensus timestamp, with a "message" child tab for a submit-message
// transaction. There is no per-message route under /topic/:topicId.

import { NetworkName } from '../map/schema';

export function hashscanTopic(network: NetworkName, topicId: string): string {
  return `https://hashscan.io/${network}/topic/${topicId}`;
}

export function hashscanTransaction(network: NetworkName, consensusTimestamp: string): string {
  return `https://hashscan.io/${network}/transaction/${consensusTimestamp}`;
}

/** One topic message: the Message tab of its submit transaction (topic, sequence number, content) */
export function hashscanMessage(network: NetworkName, consensusTimestamp: string): string {
  return `${hashscanTransaction(network, consensusTimestamp)}/message`;
}
