// src/attest/registry.ts
//
// The APIX registry topics, one per network: HCS-2 indexed registries (memo
// "hcs-2:0:86400", no submit key, no admin key) where each project registers
// its proof topic. Created once with scripts/create-proof-registry.ts.
// null: there is no registry on that network yet, and `apix proof init` refuses.

import { NetworkName } from '../map/schema';

export const PROOF_REGISTRY: Record<NetworkName, string | null> = {
  // Not created yet (APIX-45 Phase 4). Fill in from scripts/create-proof-registry.ts.
  testnet: null,
  // Out of scope for APIX-45: no mainnet registry.
  mainnet: null,
};

export function registryFor(network: NetworkName): string | null {
  return PROOF_REGISTRY[network];
}
