// src/adapters/hedera/keys.ts
//
// Normalising Hedera keys read from the mirror node into the chain-independent
// NormalisedKey. Single ED25519/ECDSA keys arrive as hex and need no decoding;
// threshold keys and contract-id keys arrive as "ProtobufEncoded" hex and are
// decoded with the SDK (@hiero-ledger/sdk + @hiero-ledger/proto).

import { Key, PublicKey, KeyList, ContractId } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { NormalisedKey, NONE_KEY } from '../../chain/adapter';

/** A key field as the mirror node returns it */
export interface MirrorKey {
  _type: 'ED25519' | 'ECDSA_SECP256K1' | 'ProtobufEncoded';
  key: string;
}

/** Flatten a decoded SDK key (PublicKey, KeyList/ThresholdKey, or ContractId) */
function fromSdkKey(key: unknown): NormalisedKey {
  if (key instanceof PublicKey) {
    return { kind: 'single', publicKeys: [key.toStringRaw().toLowerCase()], contractIds: [] };
  }
  if (key instanceof ContractId) {
    return { kind: 'contract', publicKeys: [], contractIds: [key.toString()] };
  }
  if (key instanceof KeyList) {
    const members = key.toArray();
    const publicKeys: string[] = [];
    const contractIds: string[] = [];
    for (const member of members) {
      const leaf = fromSdkKey(member);
      publicKeys.push(...leaf.publicKeys);
      contractIds.push(...leaf.contractIds);
    }
    // A ThresholdKey carries m; a plain KeyList is all-of (n-of-n).
    const threshold = (key as { threshold?: number | null }).threshold ?? members.length;
    return { kind: 'threshold', publicKeys, contractIds, threshold };
  }
  // Unknown key variant: record nothing rather than guess.
  return { ...NONE_KEY };
}

/** Normalise a mirror-node key object (or null/undefined) into a NormalisedKey */
export function normaliseMirrorKey(mirrorKey: MirrorKey | null | undefined): NormalisedKey {
  if (!mirrorKey || !mirrorKey.key) return { ...NONE_KEY };
  if (mirrorKey._type === 'ED25519' || mirrorKey._type === 'ECDSA_SECP256K1') {
    return { kind: 'single', publicKeys: [mirrorKey.key.toLowerCase()], contractIds: [] };
  }
  // ProtobufEncoded: a threshold key, key list, or contract-id key
  const bytes = Buffer.from(mirrorKey.key, 'hex');
  const decoded = (Key as unknown as { _fromProtobufKey(k: unknown): unknown })._fromProtobufKey(proto.Key.decode(bytes));
  return fromSdkKey(decoded);
}

// --- EIP-1967 proxy storage slots (the public ERC standard, not Hedera-specific) ---

export const EIP1967_SLOTS = {
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
} as const;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** The low 20 bytes of a 32-byte storage word as an EVM address, or null if zero/absent */
export function addressFromSlot(value: string | undefined | null): string | null {
  if (!value) return null;
  const hex = value.replace(/^0x/, '').padStart(64, '0');
  const address = `0x${hex.slice(-40)}`.toLowerCase();
  return address === ZERO_ADDRESS ? null : address;
}
