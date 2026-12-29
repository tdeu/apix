// src/map/parse.ts
//
// Reads apix.yaml, validates it structurally (schema.ts) and across references
// (here), and names the line of every problem. The yaml library keeps a line
// counter and a document tree, so a zod issue path like
// ['holders','treasury','threshold'] resolves to the exact line and column.

import * as fs from 'fs';
import * as path from 'path';
import { parseDocument, LineCounter, Document } from 'yaml';
import { ProductionMapSchema, ProductionMap, NetworkName } from './schema';

/** One reason the map is not acceptable, with its place in the file */
export interface ValidationError {
  message: string;
  /** 1-based line in apix.yaml, when known */
  line?: number;
  /** 1-based column, when known */
  col?: number;
  /** Dotted path to the field, for machine readers */
  path?: string;
}

export interface ParsedMap {
  /** The validated map, present only when there are no errors */
  map?: ProductionMap;
  errors: ValidationError[];
  /** The file split into lines, for finding fingerprints (id stability) */
  lines: string[];
  /** Resolve a field path to its 1-based line (for review and check findings) */
  lineOf: (fieldPath: Array<string | number>) => number | undefined;
}

export const MAP_FILENAMES = ['apix.yaml', 'apix.yml'];

/** The map file in a directory, or null if there is none */
export function findMapFile(dir: string): { path: string; rel: string } | null {
  for (const name of MAP_FILENAMES) {
    const abs = path.join(dir, name);
    if (fs.existsSync(abs)) return { path: abs, rel: name };
  }
  return null;
}

/** 0-based offset -> 1-based line */
function lineAt(lineCounter: LineCounter, offset: number | undefined): number | undefined {
  if (offset === undefined) return undefined;
  return lineCounter.linePos(offset).line;
}

function nodeOffset(doc: Document, fieldPath: Array<string | number>): number | undefined {
  const node = fieldPath.length ? doc.getIn(fieldPath, true) : doc.contents;
  const range = (node as { range?: [number, number, number] } | null)?.range;
  return Array.isArray(range) ? range[0] : undefined;
}

/** Offset of a key (not its value) inside the map at parentPath */
function keyOffset(doc: Document, parentPath: Array<string | number>, key: string): number | undefined {
  const parent = parentPath.length ? doc.getIn(parentPath, true) : doc.contents;
  const items = (parent as { items?: Array<{ key?: { value?: unknown; range?: [number, number, number] } }> } | null)?.items;
  if (!items) return undefined;
  for (const item of items) {
    if (item.key && item.key.value === key) return item.key.range?.[0];
  }
  return undefined;
}

function dotted(fieldPath: Array<string | number>): string {
  return fieldPath.map(String).join('.');
}

/** Checks that need the whole map; each points at the offending line */
function semanticErrors(map: ProductionMap, doc: Document, lineCounter: LineCounter): ValidationError[] {
  const errors: ValidationError[] = [];
  const holderNames = new Set(Object.keys(map.holders));
  const tokenNames = new Set(Object.keys(map.tokens));
  const contractNames = new Set(Object.keys(map.contracts));
  const declaredNetworks = new Set<NetworkName>(map.networks);

  const at = (fieldPath: Array<string | number>): Pick<ValidationError, 'line' | 'col' | 'path'> => {
    const offset = nodeOffset(doc, fieldPath);
    const pos = offset !== undefined ? lineCounter.linePos(offset) : undefined;
    return { line: pos?.line, col: pos?.col, path: dotted(fieldPath) };
  };

  const requireHolder = (name: string, fieldPath: Array<string | number>, what: string): boolean => {
    if (holderNames.has(name)) return true;
    errors.push({ message: `${what} names a holder "${name}" that is not defined under holders.`, ...at(fieldPath) });
    return false;
  };

  // Ids only on declared networks
  const checkNetworks = (netMap: Partial<Record<NetworkName, string>> | undefined, fieldPath: Array<string | number>): void => {
    if (!netMap) return;
    for (const net of Object.keys(netMap) as NetworkName[]) {
      if (!declaredNetworks.has(net)) {
        const offset = keyOffset(doc, fieldPath, net) ?? nodeOffset(doc, fieldPath);
        const pos = offset !== undefined ? lineCounter.linePos(offset) : undefined;
        errors.push({
          message: `id is given for network "${net}", which is not in networks: [${map.networks.join(', ')}].`,
          line: pos?.line, col: pos?.col, path: dotted([...fieldPath, net]),
        });
      }
    }
  };

  for (const [name, holder] of Object.entries(map.holders)) {
    if (holder.kind === 'person' || holder.kind === 'service') {
      checkNetworks(holder.account, ['holders', name, 'account']);
    }
    if (holder.kind === 'multisig') {
      checkNetworks(holder.account, ['holders', name, 'account']);
      if (holder.threshold > holder.members.length) {
        errors.push({
          message: `multisig "${name}" needs ${holder.threshold} signatures but lists only ${holder.members.length} members.`,
          ...at(['holders', name, 'threshold']),
        });
      }
      holder.members.forEach((member, i) => requireHolder(member, ['holders', name, 'members', i], `multisig "${name}" member`));
    }
    if (holder.kind === 'agent') {
      if (requireHolder(holder.via, ['holders', name, 'via'], `agent "${name}" via`)) {
        if (map.holders[holder.via].kind !== 'service') {
          errors.push({
            message: `agent "${name}" acts via "${holder.via}", which must be a service holder (it is a ${map.holders[holder.via].kind}).`,
            ...at(['holders', name, 'via']),
          });
        }
      }
      holder.limits.forEach((limit, i) => {
        if (limit.token !== undefined && !tokenNames.has(limit.token)) {
          errors.push({
            message: `agent "${name}" has a limit on token "${limit.token}", which is not in tokens.`,
            ...at(['holders', name, 'limits', i, 'token']),
          });
        }
      });
    }
  }

  for (const [symbol, token] of Object.entries(map.tokens)) {
    checkNetworks(token.id, ['tokens', symbol, 'id']);
    // A token key names a holder, or a contract from `contracts:` that manages
    // the token through that key (e.g. `supply: Minter`, APIX-55).
    for (const [role, ref] of Object.entries(token.keys)) {
      if (ref === undefined || ref === 'none') continue;
      const fieldPath = ['tokens', symbol, 'keys', role];
      const isHolder = holderNames.has(ref);
      const isContract = contractNames.has(ref);
      if (isHolder && isContract) {
        errors.push({
          message: `token "${symbol}" ${role} key names "${ref}", which is both a holder and a contract. Rename one of them so the key is unambiguous.`,
          ...at(fieldPath),
        });
      } else if (!isHolder && !isContract) {
        errors.push({
          message: `token "${symbol}" ${role} key names "${ref}", which is neither a holder under holders nor a contract under contracts.`,
          ...at(fieldPath),
        });
      }
    }
    // Decided-value coherence (each new field is optional)
    if (token.treasury !== undefined) {
      requireHolder(token.treasury, ['tokens', symbol, 'treasury'], `token "${symbol}" treasury`);
    }
    if (token.max_supply !== undefined && token.supply_type === undefined) {
      errors.push({ message: 'max_supply needs supply_type: finite', ...at(['tokens', symbol, 'max_supply']) });
    }
    if (token.supply_type === 'infinite' && token.max_supply !== undefined) {
      errors.push({ message: 'max_supply only applies to a finite supply; remove it or set supply_type: finite', ...at(['tokens', symbol, 'max_supply']) });
    }
    if (token.supply_type === 'finite' && token.max_supply === undefined) {
      errors.push({ message: 'a finite supply needs max_supply', ...at(['tokens', symbol, 'supply_type']) });
    }
    if (token.type === 'nft' && token.decimals !== undefined && token.decimals !== 0) {
      errors.push({ message: 'an NFT has 0 decimals', ...at(['tokens', symbol, 'decimals']) });
    }
  }

  for (const [name, contract] of Object.entries(map.contracts)) {
    checkNetworks(contract.id, ['contracts', name, 'id']);
    if (contract.admin_key !== 'none') requireHolder(contract.admin_key, ['contracts', name, 'admin_key'], `contract "${name}" admin_key`);
    if (contract.upgrade !== 'none') requireHolder(contract.upgrade.by, ['contracts', name, 'upgrade', 'by'], `contract "${name}" upgrade.by`);
  }

  return errors;
}

/** Turn zod issues into plain-language errors, each pointed at its line */
function zodErrors(issues: ReadonlyArray<{ code: string; path: PropertyKey[]; message: string; keys?: readonly string[] }>, doc: Document, lineCounter: LineCounter): ValidationError[] {
  const errors: ValidationError[] = [];
  for (const issue of issues) {
    const issuePath = issue.path.map(k => (typeof k === 'number' ? k : String(k)));
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys ?? []) {
        const offset = keyOffset(doc, issuePath, key) ?? nodeOffset(doc, issuePath);
        const pos = offset !== undefined ? lineCounter.linePos(offset) : undefined;
        errors.push({ message: `unknown field "${key}"${issuePath.length ? ` under ${dotted(issuePath)}` : ''}. Remove it or check the spelling.`, line: pos?.line, col: pos?.col, path: dotted([...issuePath, key]) });
      }
      continue;
    }
    const offset = nodeOffset(doc, issuePath);
    const pos = offset !== undefined ? lineCounter.linePos(offset) : undefined;
    const where = issuePath.length ? `${dotted(issuePath)}: ` : '';
    errors.push({ message: `${where}${issue.message}`, line: pos?.line, col: pos?.col, path: dotted(issuePath) });
  }
  return errors;
}

/** Parse and validate a map from its text */
export function parseMap(text: string): ParsedMap {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const lines = text.split('\n');
  const lineOf = (fieldPath: Array<string | number>) => lineAt(lineCounter, nodeOffset(doc, fieldPath));

  if (doc.errors.length > 0) {
    const errors = doc.errors.map(err => {
      const start = err.pos?.[0];
      const pos = start !== undefined ? lineCounter.linePos(start) : undefined;
      return { message: `the file is not valid YAML: ${err.message.split('\n')[0]}`, line: pos?.line, col: pos?.col };
    });
    return { errors, lines, lineOf };
  }

  const value = doc.toJS({ mapAsMap: false });
  const parsed = ProductionMapSchema.safeParse(value);
  if (!parsed.success) {
    return { errors: zodErrors(parsed.error.issues, doc, lineCounter), lines, lineOf };
  }

  const semantic = semanticErrors(parsed.data, doc, lineCounter);
  if (semantic.length > 0) return { errors: semantic, lines, lineOf };

  return { map: parsed.data, errors: [], lines, lineOf };
}

export interface LoadedMap extends ParsedMap {
  found: boolean;
  /** Absolute path to the map file, when found */
  file?: string;
  /** Repo-relative name (apix.yaml), for findings */
  rel: string;
}

/** Find and parse the map in a directory */
export function loadMap(dir: string): LoadedMap {
  const located = findMapFile(dir);
  if (!located) {
    return { found: false, rel: MAP_FILENAMES[0], errors: [{ message: `no ${MAP_FILENAMES[0]} found in ${path.resolve(dir)}. Run it where your production map lives.` }], lines: [], lineOf: () => undefined };
  }
  const text = fs.readFileSync(located.path, 'utf8');
  return { found: true, file: located.path, rel: located.rel, ...parseMap(text) };
}
