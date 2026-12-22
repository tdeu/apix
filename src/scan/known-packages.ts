// src/scan/known-packages.ts
//
// The Hedera packages APIX knows are real, for hedera/unknown-hedera-package
// (APIX-84). Scan time is offline: this list is the only source. Every entry
// was checked on the npm registry (npm view <name>) on 2026-12-22; the
// comment says who publishes it. Add a name only after the same check.

/** A package name that looks Hedera-related. Anything else is ignored by the rule. */
export const HEDERA_LOOKING = /hedera|hashgraph|hiero|hbar|hashconnect|hashpack/i;

/**
 * Scopes whose every package is accepted. Only the scope owner can publish
 * under a scope on npm, so a scope is as safe as listing its names one by one.
 */
export const KNOWN_HEDERA_SCOPES: readonly string[] = [
  '@hiero-ledger', // Hiero (LF Decentralized Trust): @hiero-ledger/sdk, repo github.com/hiero-ledger
  '@hashgraph', // Hashgraph / Swirlds Labs: @hashgraph/sdk, @hashgraph/hedera-wallet-connect, @hashgraph/hedera-agent-kit
  '@hashgraphonline', // Hashgraph Online (HCS standards): @hashgraphonline/standards-sdk, repo github.com/hashgraph-online
];

/** Exact names outside those scopes */
export const KNOWN_HEDERA_PACKAGES: readonly string[] = [
  'apix-hedera', // APIX itself (repo github.com/tdeu/apix)
];

/** Real packages that moved: the old name gets an info finding pointing to the new one */
export const MOVED_HEDERA_PACKAGES: Readonly<Record<string, { to: string; note: string }>> = {
  // npm marks hedera-agent-kit (v3) deprecated: "use @hashgraph/hedera-agent-kit (v4) instead"
  'hedera-agent-kit': {
    to: '@hashgraph/hedera-agent-kit',
    note: 'Hedera Agent Kit moved to @hashgraph/hedera-agent-kit in v4; the old package is deprecated. Migration guide: https://github.com/hashgraph/hedera-agent-kit-js/blob/main/docs/MIGRATION-v4.md',
  },
  // HashPack (maintainer hashpack, repo github.com/Hashpack/hashconnect) marks hashconnect deprecated on npm:
  // "will be shut down by 2026, please upgrade to WalletConnect - https://github.com/hashgraph/hedera-wallet-connect"
  hashconnect: {
    to: '@hashgraph/hedera-wallet-connect',
    note: 'HashPack deprecated HashConnect and announced its shutdown for 2026; wallets connect through Hedera WalletConnect instead: https://github.com/hashgraph/hedera-wallet-connect',
  },
};

/** Names offered as "did you mean" for a lookalike, most specific first */
export const SUGGESTED_HEDERA_PACKAGES: readonly string[] = [
  '@hashgraph/hedera-agent-kit',
  '@hashgraph/hedera-agent-kit-mcp',
  '@hashgraph/hedera-wallet-connect',
  '@hashgraphonline/standards-sdk',
  '@hashgraphonline/standards-agent-kit',
  'apix-hedera',
];

export function isKnownHederaPackage(name: string): boolean {
  const lower = name.toLowerCase();
  if (KNOWN_HEDERA_PACKAGES.includes(lower)) return true;
  const scope = lower.startsWith('@') ? lower.slice(0, lower.indexOf('/')) : '';
  return scope !== '' && KNOWN_HEDERA_SCOPES.includes(scope);
}
