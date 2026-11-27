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

  it('is published as rules version 2', () => {
    expect(RULES_VERSION).toBe(2);
  });
});
