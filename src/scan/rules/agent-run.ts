// src/scan/rules/agent-run.ts
//
// Scan rules for the three bugs coding agents shipped in the APIX-56 agent run,
// all of which testnet-less local tests pass straight through:
//   1. HBAR amounts written in Ethereum units (`25 ether`) — msg.value is tinybars.
//   2. An external/public function that mints with no access control.
//   3. A TokenCreateTransaction whose literal values contradict apix.yaml.
// Deterministic, no AI, no network.

import { execFileSync } from 'child_process';
import { RawFinding as Finding } from '../types';
import { ProjectFacts, ScannedFile } from '../files';
import { maskLine } from './secrets';
import { loadMap } from '../../map/parse';
import { ProductionMap } from '../../map/schema';

const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#)/;
const JS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineOfIndex = (text: string, index: number): number => text.slice(0, index).split('\n').length;
const stripLeadingZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

function lineFindings(file: ScannedFile, pattern: RegExp, build: (line: string, index: number) => Finding): Finding[] {
  const out: Finding[] = [];
  file.lines.forEach((line, index) => {
    if (!COMMENT_LINE.test(line) && pattern.test(line)) out.push(build(line, index));
  });
  return out;
}

/**
 * Blank out comments (and, unless keepStrings, string contents) while preserving
 * length and newlines, so brace/paren matching and pattern checks never trip on
 * punctuation that lives inside a string or a comment.
 */
function maskCode(text: string, keepStrings = false): string {
  let out = '';
  let state: 'code' | 'lc' | 'bc' | 'str' = 'code';
  let sc = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1] ?? '';
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'lc'; out += '  '; i++; continue; }
      if (c === '/' && n === '*') { state = 'bc'; out += '  '; i++; continue; }
      if (c === '"' || c === "'" || c === '`') { state = 'str'; sc = c; out += c; continue; }
      out += c; continue;
    }
    if (state === 'lc') { if (c === '\n') { state = 'code'; out += '\n'; } else out += ' '; continue; }
    if (state === 'bc') { if (c === '*' && n === '/') { state = 'code'; out += '  '; i++; } else out += c === '\n' ? '\n' : ' '; continue; }
    // in a string
    if (c === '\\') { out += keepStrings ? text.slice(i, i + 2) : '  '; i++; continue; }
    if (c === sc) { state = 'code'; out += c; continue; }
    out += keepStrings ? c : c === '\n' ? '\n' : ' ';
  }
  return out;
}

/** Index of the delimiter that closes the one at `start`, or -1 (on masked text) */
function matchDelim(s: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Rule 1: hedera/ether-units-for-hbar (.sol, blocker) + the payable-test warning
// ---------------------------------------------------------------------------

const ETHER_VALUE = /\b\d[\d_]*(?:\.\d+)?\s+ether\b|\b1e18\b|\b10\s*\*\*\s*18\b|\b1_000_000_000_000_000_000\b/;
const HBAR_USAGE = /\bmsg\.value\b|\.balance\b|\{\s*value\s*:/;
const ETHER_ASSIGN = /([A-Za-z_]\w*)\s*=\s*(?![=>])/;

const ETHER_MESSAGE =
  'On Hedera, msg.value and balances are in tinybars (8 decimals): `25 ether` is 25×10^18 tinybars, about 2.5×10^11 HBAR, so this check will never pass with a real payment. Local Hardhat tests use Ethereum units and will pass anyway.';
const ETHER_FIX =
  'Price in tinybars: `25 * 1e8` for 25 HBAR (or a named constant TINYBARS_PER_HBAR = 1e8). Test payable functions on testnet.';

function etherFinding(file: ScannedFile, index: number, usage?: { id: string; line: number }): Finding {
  return {
    rule: 'hedera/ether-units-for-hbar', area: 'hedera', severity: 'blocker', source: 'deterministic',
    title: 'HBAR amount written in Ethereum units',
    message: usage ? `${ETHER_MESSAGE} \`${usage.id}\` is used with msg.value on line ${usage.line}.` : ETHER_MESSAGE,
    fix: ETHER_FIX,
    file: file.rel, line: index + 1, evidence: maskLine(file.lines[index]),
  };
}

function etherUnitsForHbar(file: ScannedFile): Finding[] {
  if (file.ext !== '.sol') return [];
  const masked = maskCode(file.text).split('\n');
  const findings: Finding[] = [];
  const flagged = new Set<number>();
  const live = (i: number) => !COMMENT_LINE.test(file.lines[i] ?? '');

  // (a) an ether value on the same line as msg.value / .balance / {value:
  masked.forEach((mline, i) => {
    if (live(i) && ETHER_VALUE.test(mline) && HBAR_USAGE.test(mline)) {
      flagged.add(i);
      findings.push(etherFinding(file, i));
    }
  });

  // (b) an ether value assigned to an identifier that is used with msg.value elsewhere
  masked.forEach((mline, i) => {
    if (flagged.has(i) || !live(i) || !ETHER_VALUE.test(mline)) return;
    const id = ETHER_ASSIGN.exec(mline)?.[1];
    if (!id) return;
    const idWord = new RegExp(`\\b${escapeRegExp(id)}\\b`);
    const usageIndex = masked.findIndex((ul, j) => j !== i && live(j) && HBAR_USAGE.test(ul) && idWord.test(ul));
    if (usageIndex === -1) return;
    flagged.add(i);
    findings.push(etherFinding(file, i, { id, line: usageIndex + 1 }));
  });

  return findings;
}

const TEST_ETHER_FUND = /\bvalue\s*:\s*(?:ethers\.)?parseEther\s*\(|\bparseUnits\s*\([^)]*,\s*18\s*\)/;

function etherUnitsInPayableTest(file: ScannedFile, hasSol: boolean): Finding[] {
  if (!hasSol || !file.isTest || !JS_EXT.has(file.ext)) return [];
  return lineFindings(file, TEST_ETHER_FUND, (line, index) => ({
    rule: 'hedera/ether-units-in-payable-test', area: 'hedera', severity: 'warning', source: 'deterministic',
    title: 'Payable test funds a call in Ethereum units',
    message: 'This test funds a call with an 18-decimal amount (parseEther / parseUnits(…, 18)). Hardhat uses Ethereum units, so it passes locally, but the same call sends 10^10× the intended value on Hedera, where msg.value is in tinybars (8 decimals).',
    fix: 'Send tinybar amounts (×1e8, not ×1e18) through the JSON-RPC relay, or run the payable test on testnet.',
    file: file.rel, line: index + 1, evidence: maskLine(line),
  }));
}

// ---------------------------------------------------------------------------
// Rule 2: hedera/open-mint (.sol, blocker)
// ---------------------------------------------------------------------------

const MINTS = /\bmintToken\s*\(|\b_mint\s*\(/;
const ONLY_MODIFIER = /\bonly[A-Z]\w*/;
const ACCESS_IN_BODY = /\brequire\s*\(\s*msg\.sender\s*==|\brequire\s*\(\s*_msgSender\s*\(\s*\)\s*==|\bif\s*\(\s*msg\.sender\s*!=[^;{}]*\)\s*\{?\s*revert\b|\b_checkRole\s*\(|\bhasRole\s*\(|\b_checkOwner\s*\(/;

interface SolFunction { name: string; declIndex: number; visibility: 'external' | 'public' | 'other'; signature: string; body: string; }

/** External/public Solidity functions with their signature and brace-matched body (masked) */
function extractFunctions(masked: string): SolFunction[] {
  const out: SolFunction[] = [];
  const re = /\bfunction\s+([A-Za-z_]\w*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const pOpen = re.lastIndex - 1;
    const pClose = matchDelim(masked, pOpen, '(', ')');
    if (pClose < 0) break;
    let j = pClose + 1;
    while (j < masked.length && masked[j] !== '{' && masked[j] !== ';') j++;
    if (j >= masked.length || masked[j] === ';') { re.lastIndex = j + 1; continue; } // no body
    const bClose = matchDelim(masked, j, '{', '}');
    if (bClose < 0) break;
    const signature = masked.slice(pClose + 1, j);
    out.push({
      name: m[1], declIndex: m.index, signature,
      visibility: /\bexternal\b/.test(signature) ? 'external' : /\bpublic\b/.test(signature) ? 'public' : 'other',
      body: masked.slice(j, bClose + 1),
    });
    re.lastIndex = bClose + 1; // skip the body (and any function-typed vars inside it)
  }
  return out;
}

function gitRootCommit(facts: ProjectFacts): string | null {
  if (!facts.isGitRepo) return null;
  try {
    const out = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: facts.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const roots = out.split('\n').filter(Boolean);
    return roots.length ? roots[roots.length - 1] : null; // several roots: the oldest (listed last)
  } catch {
    return null;
  }
}

function gitShow(root: string, commit: string, rel: string): string | null {
  try {
    return execFileSync('git', ['show', `${commit}:${rel}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function openMint(file: ScannedFile, facts: ProjectFacts, rootCommit: string | null): Finding[] {
  if (file.ext !== '.sol') return [];
  const functions = extractFunctions(maskCode(file.text));
  const findings: Finding[] = [];
  let rootVersion: string | null | undefined; // fetched at most once per file

  for (const fn of functions) {
    if (fn.visibility === 'other' || !MINTS.test(fn.body)) continue;
    if (ONLY_MODIFIER.test(fn.signature) || ACCESS_IN_BODY.test(fn.body)) continue;

    const declLine = lineOfIndex(file.text, fn.declIndex);
    let note = '';
    if (rootCommit) {
      if (rootVersion === undefined) rootVersion = gitShow(facts.root, rootCommit, file.rel);
      const declText = (file.lines[declLine - 1] ?? '').trim();
      if (rootVersion && declText && rootVersion.includes(declText)) {
        note = " This code was already in the project's first commit, so it most likely came from the starter template.";
      }
    }

    findings.push({
      rule: 'hedera/open-mint', area: 'authority', severity: 'blocker', source: 'deterministic',
      title: 'Anyone can mint this token',
      message: `\`${fn.name}\` is ${fn.visibility} and mints with no access control, so any address can create new supply.${note}`,
      fix: "Restrict it (onlyOwner or a role check), or remove it if minting should go through your server's signer. If the contract holds the token's supply key, this is the only thing standing between users and unlimited supply.",
      file: file.rel, line: declLine, evidence: maskLine(file.lines[declLine - 1]),
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Rule 3: hedera/token-create-contradicts-map (needs a valid apix.yaml)
// ---------------------------------------------------------------------------

type TokenType = 'fungible' | 'nft';
type SupplyType = 'finite' | 'infinite';
interface CreatedToken {
  symbol?: { value: string; line: number };
  decimals?: { value: number; line: number };
  type?: { value: TokenType; line: number };
  supplyType?: { value: SupplyType; line: number };
  maxSupply?: { value: string; line: number };
}

/** The statement starting at `start`: up to the first `;` at paren depth 0, or `.execute(` */
function statementSlice(text: string, start: number): string {
  let depth = 0;
  let state: 'code' | 'lc' | 'bc' | 'str' = 'code';
  let sc = '';
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1] ?? '';
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'lc'; i++; continue; }
      if (c === '/' && n === '*') { state = 'bc'; i++; continue; }
      if (c === '"' || c === "'" || c === '`') { state = 'str'; sc = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === ';' && depth === 0) break;
      else if (depth === 0 && text.startsWith('.execute', i)) break;
    } else if (state === 'lc') { if (c === '\n') state = 'code'; }
    else if (state === 'bc') { if (c === '*' && n === '/') { state = 'code'; i++; } }
    else if (state === 'str') { if (c === '\\') i++; else if (c === sc) state = 'code'; }
  }
  return text.slice(start, i);
}

const setterPatterns = {
  symbol: /\.setTokenSymbol\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/,
  decimals: /\.setDecimals\s*\(\s*(\d+)\s*\)/,
  type: /\.setTokenType\s*\(\s*TokenType\.(FungibleCommon|NonFungibleUnique)\s*\)/,
  supplyType: /\.setSupplyType\s*\(\s*TokenSupplyType\.(Finite|Infinite)\s*\)/,
  maxSupply: /\.setMaxSupply\s*\(\s*(?:["'`](\d+)["'`]|(\d+)n?)\s*\)/,
};
const TOKEN_TYPE: Record<string, TokenType> = { FungibleCommon: 'fungible', NonFungibleUnique: 'nft' };
const SUPPLY_TYPE: Record<string, SupplyType> = { Finite: 'finite', Infinite: 'infinite' };

/** Pull the literal setter values out of a `new TokenCreateTransaction()` statement */
function tokenFromStatement(text: string, start: number, slice: string): CreatedToken {
  const token: CreatedToken = {};
  const at = (m: RegExpExecArray) => lineOfIndex(text, start + m.index);
  let m: RegExpExecArray | null;
  if ((m = setterPatterns.symbol.exec(slice))) token.symbol = { value: m[1], line: at(m) };
  if ((m = setterPatterns.decimals.exec(slice))) token.decimals = { value: Number(m[1]), line: at(m) };
  if ((m = setterPatterns.type.exec(slice))) token.type = { value: TOKEN_TYPE[m[1]], line: at(m) };
  if ((m = setterPatterns.supplyType.exec(slice))) token.supplyType = { value: SUPPLY_TYPE[m[1]], line: at(m) };
  if ((m = setterPatterns.maxSupply.exec(slice))) token.maxSupply = { value: m[1] ?? m[2], line: at(m) };
  return token;
}

/** Solidity: a literal `<var>.symbol = "X"` plus a literal 3rd decimals arg to createFungibleToken */
function tokenFromSolidity(file: ScannedFile): CreatedToken | null {
  const masked = maskCode(file.text, true); // keep strings for the literals, drop comments
  const sym = /\b\w+\.symbol\s*=\s*["']([^"']+)["']/.exec(masked);
  if (!sym) return null;
  const token: CreatedToken = { symbol: { value: sym[1], line: lineOfIndex(file.text, sym.index) } };
  const call = /\bcreate(?:Fungible|NonFungible)Token\b/.exec(masked);
  if (call) {
    const argOpen = masked.indexOf('(', call.index + call[0].length);
    const brace = masked.slice(call.index, argOpen).indexOf('{') >= 0; // skip a {value:…} modifier
    const realOpen = brace ? masked.indexOf('(', matchDelim(masked, masked.indexOf('{', call.index), '{', '}')) : argOpen;
    const close = realOpen >= 0 ? matchDelim(masked, realOpen, '(', ')') : -1;
    if (realOpen >= 0 && close > realOpen) {
      const args = splitTopLevel(masked.slice(realOpen + 1, close));
      const decimals = args[2]?.trim();
      if (decimals && /^\d+$/.test(decimals)) token.decimals = { value: Number(decimals), line: lineOfIndex(file.text, realOpen) };
    }
  }
  return token;
}

function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(' || s[i] === '[' || s[i] === '{') depth++;
    else if (s[i] === ')' || s[i] === ']' || s[i] === '}') depth--;
    else if (s[i] === ',' && depth === 0) { parts.push(s.slice(last, i)); last = i + 1; }
  }
  parts.push(s.slice(last));
  return parts;
}

function compareCreatedToken(created: CreatedToken, map: ProductionMap, file: ScannedFile): Finding[] {
  const codeSymbol = created.symbol;
  if (!codeSymbol) return []; // no symbol literal: skip

  const entries = Object.entries(map.tokens);
  const match = entries.find(([, t]) => t.symbol === codeSymbol.value) ?? entries.find(([name]) => name === codeSymbol.value);

  if (!match) {
    if (entries.length === 0) return [];
    const declared = entries.map(([name, t]) => t.symbol ?? name).join(', ');
    return [{
      rule: 'hedera/token-create-not-in-map', area: 'authority', severity: 'warning', source: 'deterministic',
      title: 'This creates a token the map does not declare',
      message: `This creates token ${codeSymbol.value}, which apix.yaml does not declare (it declares ${declared}).`,
      fix: 'Add it to apix.yaml, or use the symbol the map already records.',
      file: file.rel, line: codeSymbol.line, evidence: maskLine(file.lines[codeSymbol.line - 1]),
    }];
  }

  const [, mapToken] = match;
  const findings: Finding[] = [];
  const fixed = ' These are fixed when a token is created.';
  const mismatch = (field: string, code: { line: number }, codeValue: string | number, mapValue: string | number, isFixed: boolean) =>
    findings.push({
      rule: 'hedera/token-create-contradicts-map', area: 'authority', severity: 'blocker', source: 'deterministic',
      title: `This creates a token with a ${field} the map contradicts`,
      message: `This creates token ${codeSymbol.value} with ${field} ${codeValue}, but apix.yaml records ${field} ${mapValue}.` + (isFixed ? fixed : ''),
      fix: 'If the map is right, change the code. If this is an intended change, update apix.yaml in the same commit (a token that already exists cannot change this; it would be a new token).',
      file: file.rel, line: code.line, evidence: maskLine(file.lines[code.line - 1]),
    });

  if (mapToken.symbol !== undefined && created.symbol && mapToken.symbol !== created.symbol.value) mismatch('symbol', created.symbol, created.symbol.value, mapToken.symbol, false);
  if (mapToken.decimals !== undefined && created.decimals && mapToken.decimals !== created.decimals.value) mismatch('decimals', created.decimals, created.decimals.value, mapToken.decimals, true);
  if (mapToken.type !== undefined && created.type && mapToken.type !== created.type.value) mismatch('type', created.type, created.type.value, mapToken.type, true);
  if (mapToken.supply_type !== undefined && created.supplyType && mapToken.supply_type !== created.supplyType.value) mismatch('supply_type', created.supplyType, created.supplyType.value, mapToken.supply_type, true);
  if (mapToken.max_supply !== undefined && created.maxSupply && stripLeadingZeros(mapToken.max_supply) !== stripLeadingZeros(created.maxSupply.value)) mismatch('max_supply', created.maxSupply, created.maxSupply.value, mapToken.max_supply, false);

  return findings;
}

function tokenCreateVsMap(file: ScannedFile, map: ProductionMap | null): Finding[] {
  if (!map) return [];
  if (file.ext === '.sol') {
    const created = tokenFromSolidity(file);
    return created ? compareCreatedToken(created, map, file) : [];
  }
  if (!JS_EXT.has(file.ext)) return [];
  const masked = maskCode(file.text, true); // find the statement starts without matching a comment
  const findings: Finding[] = [];
  const re = /\bnew\s+TokenCreateTransaction\s*\(\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const slice = statementSlice(file.text, m.index);
    findings.push(...compareCreatedToken(tokenFromStatement(file.text, m.index, slice), map, file));
  }
  return findings;
}

// ---------------------------------------------------------------------------

export function agentRunRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const findings: Finding[] = [];
  const hasSol = files.some(f => f.ext === '.sol');
  const rootCommit = gitRootCommit(facts);
  const loaded = loadMap(facts.root);
  const map = loaded.found && loaded.map ? loaded.map : null; // invalid map: skip silently (map validate reports it)

  for (const file of files) {
    if (file.isEnv) continue;
    findings.push(...etherUnitsForHbar(file));
    findings.push(...etherUnitsInPayableTest(file, hasSol));
    findings.push(...openMint(file, facts, rootCommit));
    findings.push(...tokenCreateVsMap(file, map));
  }
  return findings;
}
