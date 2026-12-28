// src/agent-rules/brief.ts
//
// The session-start brief: a short summary of the decisions recorded in
// apix.yaml, injected into a Claude Code session at startup / resume / clear /
// compact so the agent knows what is already decided before it touches a key,
// token or contract. Pure apart from reading apix.yaml and the committed
// `apix check` artifact. Public structure only — ids, names, roles — never a
// private key or an env value (it reads neither).

import * as fs from 'fs';
import * as path from 'path';
import { loadMap } from '../map/parse';
import { ProductionMap, TOKEN_KEY_ROLES, NetworkName } from '../map/schema';

const MAX = 2800;
const MORE = '…more in apix.yaml';

const NO_MAP =
  'APIX: no apix.yaml in this project, so token and key decisions are not recorded. Run `npx --no-install apix map schema` for the format, and record decisions before creating tokens.';

const invalid = (n: number): string =>
  `APIX: apix.yaml is invalid (${n} problem${n === 1 ? '' : 's'}); run \`npx --no-install apix map validate\` before relying on it.`;

/** Join lines up to the budget; if any were dropped, end with "…more in apix.yaml" */
function assemble(lines: string[]): string {
  let out = '';
  let truncated = false;
  for (const line of lines) {
    const candidate = out ? `${out}\n${line}` : line;
    if (candidate.length > MAX - (MORE.length + 1)) {
      truncated = true;
      break;
    }
    out = candidate;
  }
  return truncated ? (out ? `${out}\n${MORE}` : MORE) : out;
}

/** The ids a token or contract declares, e.g. "testnet 0.0.2, mainnet 0.0.9" */
function idsLine(id: Partial<Record<NetworkName, string>>, networks: NetworkName[]): string {
  return networks.filter(n => id[n]).map(n => `${n} ${id[n]}`).join(', ');
}

function tokenLines(map: ProductionMap): string[] {
  return Object.entries(map.tokens).map(([name, token]) => {
    const nameSym = token.symbol && token.symbol !== name ? `${name} (${token.symbol})` : name;
    const fields: string[] = [];
    if (token.type !== undefined) fields.push(token.type);
    if (token.decimals !== undefined) fields.push(`decimals ${token.decimals}`);
    if (token.supply_type !== undefined) fields.push(`${token.supply_type}${token.max_supply !== undefined ? ` max ${token.max_supply}` : ''}`);
    if (token.treasury !== undefined) fields.push(`treasury ${token.treasury}`);

    // A key may name a contract that manages the token (APIX-55): say so, so it is not read as a holder
    const keyEntries = TOKEN_KEY_ROLES.filter(r => token.keys[r] !== undefined).map(r => {
      const ref = token.keys[r]!;
      return ref !== 'none' && !map.holders[ref] && map.contracts[ref] ? `${r} ${ref} (contract)` : `${r} ${ref}`;
    });
    const keysPart = keyEntries.length
      ? `keys: ${keyEntries.join(', ')}${Object.values(token.keys).includes('none') ? ' (none = must not exist)' : ''}`
      : '';
    const ids = idsLine(token.id, map.networks);

    const parts = [fields.length ? `${nameSym}: ${fields.join(', ')}` : nameSym];
    if (keysPart) parts.push(keysPart);
    if (ids) parts.push(`ids: ${ids}`);
    return parts.join(' · ');
  });
}

function caveatLines(map: ProductionMap): string[] {
  const lines: string[] = [];
  for (const [name, token] of Object.entries(map.tokens)) for (const c of token.caveats ?? []) lines.push(`- ${name}: ${c}`);
  for (const [name, contract] of Object.entries(map.contracts)) for (const c of contract.caveats ?? []) lines.push(`- ${name}: ${c}`);
  return lines.length ? ['Caveats:', ...lines] : [];
}

function contractLines(map: ProductionMap): string[] {
  return Object.entries(map.contracts).map(([name, contract]) => {
    const upgrade = contract.upgrade === 'none'
      ? 'upgrade none'
      : `upgrade by ${contract.upgrade.by}${contract.upgrade.timelock ? `, timelock ${contract.upgrade.timelock}` : ''}`;
    const ids = idsLine(contract.id, map.networks);
    const parts = [`${name}: admin key ${contract.admin_key}, ${upgrade}`];
    if (ids) parts.push(`ids: ${ids}`);
    return parts.join(' · ');
  });
}

function holdersLine(map: ProductionMap): string[] {
  const holders = Object.entries(map.holders);
  if (holders.length === 0) return [];
  const parts = holders.map(([name, h]) => `${name} (${h.kind}${h.kind === 'multisig' ? `, ${h.threshold}-of-${h.members.length}` : ''})`);
  return [`Holders: ${parts.join(', ')}`];
}

/** The last committed `apix check` result per declared network, read from the file only */
function lastCheckLines(map: ProductionMap, root: string): string[] {
  const lines: string[] = [];
  for (const network of map.networks) {
    const file = path.join(root, 'apix', `check.${network}.json`); // == checkArtifactPath(root, network)
    try {
      if (!fs.existsSync(file)) continue;
      const summary = JSON.parse(fs.readFileSync(file, 'utf8')).summary ?? {};
      const blockers = summary.blocker ?? 0;
      const warnings = summary.warning ?? 0;
      lines.push(`Last apix check on ${network}: ${blockers} blockers, ${warnings} warnings (run \`npx --no-install apix check --network ${network}\` to refresh).`);
    } catch {
      /* unreadable artifact: skip it */
    }
  }
  return lines;
}

function validBrief(map: ProductionMap, root: string): string {
  const header = `APIX · decisions recorded in apix.yaml for ${map.project} (networks: ${map.networks.join(', ')}). ` +
    'Read apix.yaml before changing any key, decimals, supply, unit or token id; if a change is intended, update apix.yaml in the same commit.';
  const lines = [
    header,
    ...tokenLines(map),
    ...caveatLines(map),
    ...contractLines(map),
    ...holdersLine(map),
    ...lastCheckLines(map, root),
  ];
  return assemble(lines);
}

/** The session-start brief, or null when nothing can be read (fail open). */
export function buildBrief(root: string): string | null {
  try {
    const loaded = loadMap(root);
    if (!loaded.found) return NO_MAP;
    if (!loaded.map) return invalid(loaded.errors.length);
    return validBrief(loaded.map, root);
  } catch {
    return null;
  }
}
