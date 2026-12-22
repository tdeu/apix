// src/attest/registry.ts
//
// The APIX registry topics, one per network: HCS-2 indexed registries (memo
// "hcs-2:0:86400", no submit key, no admin key) where each project registers
// its proof topic. Created once with scripts/create-proof-registry.ts.
// null: there is no registry on that network yet, and `apix proof init` refuses.

import { NetworkName } from '../map/schema';

export const PROOF_REGISTRY: Record<NetworkName, string | null> = {
  // Created 2026-12-21 by 0.0.10780747 (transaction 0.0.10780747@1797862954.320620765)
  testnet: '0.0.11969806',
  // Out of scope for APIX-45: no mainnet registry.
  mainnet: null,
};

export function registryFor(network: NetworkName): string | null {
  return PROOF_REGISTRY[network];
}
