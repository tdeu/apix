// src/map/review.ts
//
// Deterministic review of a valid production map: patterns that put authority
// at risk, reported in the shared finding format (area "authority", file
// apix.yaml with the line of the declaration). No chain, no network, no AI.

import { RawFinding } from '../scan/types';
import { ProductionMap, MapHolder } from './schema';

const MAP_FILE = 'apix.yaml';

/** Is this holder a single key (one person or one service), not a multisig? */
function isSingleKey(holder: MapHolder | undefined): boolean {
  return holder?.kind === 'person' || holder?.kind === 'service';
}

export function reviewMap(map: ProductionMap, lineOf: (path: Array<string | number>) => number | undefined): RawFinding[] {
  const findings: RawFinding[] = [];
  const holder = (name: string | undefined): MapHolder | undefined => (name && name !== 'none' ? map.holders[name] : undefined);

  const add = (f: Omit<RawFinding, 'area' | 'source'>) => findings.push({ ...f, area: 'authority', source: 'deterministic' });

  // Token admin keys and supply keys
  for (const [symbol, token] of Object.entries(map.tokens)) {
    const adminName = token.keys.admin;
    if (adminName && adminName !== 'none' && isSingleKey(holder(adminName))) {
      add({
        rule: 'map/single-key-admin',
        severity: 'warning',
        title: 'Token admin key held by a single key',
        message: `The admin key of token "${symbol}" is held by "${adminName}", a single ${holder(adminName)!.kind}. One compromised key can change the token.`,
        fix: `Hold the admin key with a multisig, or set it to "none" if the token should be immutable.`,
        file: MAP_FILE,
        line: lineOf(['tokens', symbol, 'keys', 'admin']),
        subject: `tokens.${symbol}.keys.admin`,
        reviewed: { admin: adminName, holder: holder(adminName) },
      });
    }
    const supplyName = token.keys.supply;
    if (supplyName && supplyName !== 'none' && holder(supplyName)?.kind === 'person') {
      add({
        rule: 'map/supply-key-held-by-person',
        severity: 'warning',
        title: 'Token supply key held by a person',
        message: `The supply key of token "${symbol}" is held by "${supplyName}", a person. Minting should go through the signer service, not a person's key.`,
        fix: `Move the supply key to the signer service holder.`,
        file: MAP_FILE,
        line: lineOf(['tokens', symbol, 'keys', 'supply']),
        subject: `tokens.${symbol}.keys.supply`,
        reviewed: { supply: supplyName, holder: holder(supplyName) },
      });
    }
  }

  // Contract admin keys and upgrade rights
  for (const [name, contract] of Object.entries(map.contracts)) {
    const adminName = contract.admin_key;
    if (adminName !== 'none' && isSingleKey(holder(adminName))) {
      add({
        rule: 'map/single-key-admin',
        severity: 'warning',
        title: 'Contract admin key held by a single key',
        message: `The admin key of contract "${name}" is held by "${adminName}", a single ${holder(adminName)!.kind}. One compromised key can change the contract.`,
        fix: `Hold the admin key with a multisig, or set it to "none".`,
        file: MAP_FILE,
        line: lineOf(['contracts', name, 'admin_key']),
        subject: `contracts.${name}.admin_key`,
        reviewed: { admin_key: adminName, holder: holder(adminName) },
      });
    }
    if (contract.upgrade !== 'none') {
      const by = contract.upgrade.by;
      if (isSingleKey(holder(by))) {
        add({
          rule: 'map/single-key-upgrade',
          severity: 'warning',
          title: 'Contract upgrade right held by a single key',
          message: `Contract "${name}" can be upgraded by "${by}", a single ${holder(by)!.kind}. One compromised key can replace the contract's code.`,
          fix: `Require a multisig to upgrade, and add a timelock.`,
          file: MAP_FILE,
          line: lineOf(['contracts', name, 'upgrade', 'by']),
          subject: `contracts.${name}.upgrade.by`,
          reviewed: { upgrade: contract.upgrade, holder: holder(by) },
        });
      }
      // Wasabi pattern: the same single holder can both administer and upgrade, with no delay
      if (adminName !== 'none' && by === adminName && !contract.upgrade.timelock) {
        add({
          rule: 'map/admin-and-upgrade-no-timelock',
          severity: 'blocker',
          title: 'One holder can administer and upgrade a contract with no timelock',
          message: `Contract "${name}" names "${adminName}" as both admin_key and upgrade.by with no timelock. That holder can change the code and drain the contract in one step (the "Wasabi" pattern).`,
          fix: `Split admin and upgrade across different holders, or add a timelock to upgrade so a change can be seen and stopped.`,
          file: MAP_FILE,
          line: lineOf(['contracts', name, 'upgrade']),
          subject: `contracts.${name}.upgrade`,
          reviewed: { admin_key: adminName, upgrade: contract.upgrade, holder: holder(adminName) },
        });
      }
    }
  }

  // Agents must have limits
  for (const [name, h] of Object.entries(map.holders)) {
    if (h.kind === 'agent' && h.limits.length === 0) {
      add({
        rule: 'map/agent-without-limits',
        severity: 'blocker',
        title: 'Agent has no limits',
        message: `Agent "${name}" has no limits, so it may spend or mint without any cap through "${h.via}".`,
        fix: `Add at least one limit (action, max, per) under this agent.`,
        file: MAP_FILE,
        line: lineOf(['holders', name]),
        subject: `holders.${name}`,
        reviewed: h,
      });
    }
  }

  return findings;
}
