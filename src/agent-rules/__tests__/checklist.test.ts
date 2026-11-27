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

  it('tells agents to run the project-local scan, not plain npx apix', () => {
    expect(CHECKLIST).toContain('npx --no-install apix scan');
  });

  it('has a Decisions section', () => {
    expect(CHECKLIST).toContain('### Decisions');
  });

  it('tells agents to validate the map after editing it', () => {
    expect(CHECKLIST).toContain('map validate');
  });

  it('does not tell agents to write a `caveats:` field the map schema lacks', () => {
    // The map schema has no `caveats:` field yet; it arrives in APIX-70. Until then,
    // caveats go in a code comment + the PR. Flip this assertion to `toContain` once
    // the field exists.
    expect(CHECKLIST).not.toContain('caveats:');
  });

  it('is published as rules version 2', () => {
    expect(RULES_VERSION).toBe(2);
  });
});
