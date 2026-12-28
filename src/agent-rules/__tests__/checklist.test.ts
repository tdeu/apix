// APIX-67: the agent checklist must carry correct Hedera unit guidance.
// The old "18 in the EVM" wording led an agent to price a Solidity contract in `ether`.

import { CHECKLIST, RULES_VERSION } from '../checklist';

describe('agent checklist content', () => {
  it('no longer claims HBAR is 18 decimals inside the EVM', () => {
    expect(CHECKLIST).not.toContain('18 in the EVM');
  });

  it('gives tinybar-based Hedera unit guidance', () => {
    expect(CHECKLIST).toContain('tinybars');
    expect(CHECKLIST).toContain('25 * 1e8');
  });

  it('tells agents to run the project-local verify, not plain npx apix', () => {
    expect(CHECKLIST).toContain('npx --no-install apix verify');
  });

  it('has a Decisions section', () => {
    expect(CHECKLIST).toContain('### Decisions');
  });

  it('tells agents to validate the map after editing it', () => {
    expect(CHECKLIST).toContain('map validate');
  });

  it('points agents at the apix.yaml `caveats:` field (added in APIX-70)', () => {
    // The map schema now has a `caveats:` field (token and contract), so the rules
    // may send caveats there alongside a code comment and the PR.
    expect(CHECKLIST).toContain('caveats:');
  });

  it('points agents to Hedera\'s docs MCP for Hedera facts (APIX-76)', () => {
    expect(CHECKLIST).toContain('hedera-docs');
    expect(CHECKLIST).toContain('search_hedera');
    expect(CHECKLIST).toContain('docs.hedera.com');
  });

  it('tells agents to test payable and HTS code on Solo or testnet (APIX-80)', () => {
    expect(CHECKLIST).toContain("Test payable and HTS code on Solo (Hedera's local network) or testnet, not only on Hardhat's\n  in-process network");
  });

  it('is published as rules version 5', () => {
    expect(RULES_VERSION).toBe(5);
  });
});
