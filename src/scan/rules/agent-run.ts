// src/scan/rules/agent-run.ts
//
// Scan rules for the three bugs coding agents shipped in the APIX-56 agent run,
// all of which testnet-less local tests pass straight through:
//   1. An HBAR price written in Ethereum units (`25 ether`, parseEther) that a
//      contract compares with msg.value (tinybars) — traced one hop from the
//      price parameter/field to the ether-scale value, in Solidity or a TS caller.
//   2. An external/public function that mints with no access control.
//   3. A TokenCreateTransaction whose literal values contradict apix.yaml.
// Deterministic, no AI, no network, no general dataflow (one hop only).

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

/**
 * Blank out comments (and, unless keepStrings, string contents) while preserving
 * length and newlines, so brace/paren matching and pattern checks never trip on
 * punctuation that lives inside a string or a comment.
 */
export function maskCode(text: string, keepStrings = false): string {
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
export function matchDelim(s: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Split a comma-separated argument list at top nesting level only */
export function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { parts.push(s.slice(last, i)); last = i + 1; }
  }
  parts.push(s.slice(last));
  return parts;
}

// --- Shared Solidity structure (all on masked text) ---------------------------

interface SolContract { name: string; start: number; end: number; }
interface SolFunction { name: string; declIndex: number; visibility: 'external' | 'public' | 'other'; signature: string; body: string; params: string[]; }

function parseContracts(masked: string): SolContract[] {
  const out: SolContract[] = [];
  const re = /\b(?:contract|library|interface)\s+(\w+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const brace = masked.indexOf('{', re.lastIndex);
    if (brace < 0) break;
    const end = matchDelim(masked, brace, '{', '}');
    if (end < 0) break;
    out.push({ name: m[1], start: brace, end });
    re.lastIndex = end + 1;
  }
  return out;
}

/** The parameter names of a Solidity parameter list, in order */
function parseParams(paramList: string): string[] {
  return splitTopLevel(paramList).map(p => p.trim()).filter(Boolean).map(p => p.match(/(\w+)\s*$/)?.[1] ?? '');
}

/** External/public (and internal) Solidity functions with signature, body and params (masked) */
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
    if (j >= masked.length || masked[j] === ';') { re.lastIndex = j + 1; continue; }
    const bClose = matchDelim(masked, j, '{', '}');
    if (bClose < 0) break;
    const signature = masked.slice(pClose + 1, j);
    out.push({
      name: m[1], declIndex: m.index, signature,
      visibility: /\bexternal\b/.test(signature) ? 'external' : /\bpublic\b/.test(signature) ? 'public' : 'other',
      body: masked.slice(j, bClose + 1),
      params: parseParams(masked.slice(pOpen + 1, pClose)),
    });
    re.lastIndex = bClose + 1;
  }
  return out;
}

function parseStructs(body: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const re = /\bstruct\s+(\w+)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const fields = m[2].split(';').map(s => s.trim()).filter(Boolean).map(s => s.match(/(\w+)\s*$/)?.[1] ?? '').filter(Boolean);
    out.set(m[1], fields);
  }
  return out;
}

/** The trailing identifier of an expression compared with msg.value (product.price → price) */
function trailingIdent(expr: string): string | null {
  const parts = expr.replace(/\[[^\]]*\]/g, '').split('.');
  return parts[parts.length - 1].match(/^[A-Za-z_]\w*/)?.[0] ?? null;
}

// --- Rule 1: hedera/ether-units-for-hbar --------------------------------------

const ETHER_VALUE = /\b\d[\d_]*(?:\.\d+)?\s+ether\b|\b1e18\b|\b10\s*\*\*\s*18\b|\b1_000_000_000_000_000_000\b/;
const HBAR_USAGE = /\bmsg\.value\b|\.balance\b|\{\s*value\s*:/;
const MSG_VALUE_CMP = /\bmsg\.value\s*(?:==|!=|>=|<=|>|<)\s*([A-Za-z_][\w.[\]]*)|([A-Za-z_][\w.[\]]*)\s*(?:==|!=|>=|<=|>|<)\s*msg\.value/g;
const TS_ETHER_ARG = /(?:ethers\.)?parseEther\s*\(|parseUnits\s*\([^)]*,\s*18\s*\)|\b1e18\b|\b10\s*\*\*\s*18\b|\b1_000_000_000_000_000_000\b/;

const ETHER_MESSAGE =
  'On Hedera, msg.value and balances are in tinybars (8 decimals): `25 ether` is 25×10^18 tinybars, about 2.5×10^11 HBAR, so this check will never pass with a real payment. Local Hardhat tests use Ethereum units and will pass anyway.';
const ETHER_FIX =
  'Price in tinybars: `25 * 1e8` for 25 HBAR (or a named constant TINYBARS_PER_HBAR = 1e8). Test payable functions on testnet.';

function etherFinding(file: ScannedFile, index: number, message = ETHER_MESSAGE, severity: 'blocker' | 'warning' = 'blocker'): Finding {
  return {
    rule: 'hedera/ether-units-for-hbar', area: 'hedera', severity, source: 'deterministic',
    title: 'HBAR amount written in Ethereum units', message, fix: ETHER_FIX,
    file: file.rel, line: index + 1, evidence: maskLine(file.lines[index]),
  };
}

/** A function or struct name whose argument at `index` becomes a price compared with msg.value */
export interface PriceSink { name: string; index: number; compareLine: number; solFile: string; struct?: { field: string }; }

/** Solidity side of rule 1: flag ether-scale prices, and record price sinks for the TS pass */
function solidityPrices(file: ScannedFile): { findings: Finding[]; sinks: PriceSink[] } {
  const masked = maskCode(file.text);
  const maskedLines = masked.split('\n');
  const findings: Finding[] = [];
  const sinks: PriceSink[] = [];
  const flagged = new Set<number>(); // 0-based line indices already reported
  const live = (i: number) => !COMMENT_LINE.test(file.lines[i] ?? '');
  const add = (lineIndex: number, message?: string) => {
    if (flagged.has(lineIndex) || !live(lineIndex)) return;
    flagged.add(lineIndex);
    findings.push(etherFinding(file, lineIndex, message));
  };

  for (const contract of parseContracts(masked)) {
    const body = masked.slice(contract.start, contract.end + 1);
    const startLine = lineOfIndex(masked, contract.start);
    const endLine = lineOfIndex(masked, contract.end);

    // (A) an ether value on the same line as msg.value / .balance / {value: — needs no price field
    for (let i = startLine - 1; i <= endLine - 1 && i < maskedLines.length; i++) {
      if (live(i) && ETHER_VALUE.test(maskedLines[i]) && HBAR_USAGE.test(maskedLines[i])) add(i);
    }

    // Fields (or bare names) compared with msg.value, and the first such line
    const priceFields = new Map<string, number>();
    let cmp: RegExpExecArray | null;
    MSG_VALUE_CMP.lastIndex = 0;
    while ((cmp = MSG_VALUE_CMP.exec(body))) {
      const field = trailingIdent(cmp[1] ?? cmp[2] ?? '');
      if (field && !priceFields.has(field)) priceFields.set(field, lineOfIndex(masked, contract.start + cmp.index));
    }
    if (priceFields.size === 0) continue;
    const anyCompareLine = priceFields.values().next().value as number;

    // Struct sinks: a struct whose field is a price field → that field's positional index
    const structSinks = new Map<string, { index: number; field: string }>();
    for (const [name, fields] of parseStructs(body)) {
      fields.forEach((f, i) => { if (priceFields.has(f)) structSinks.set(name, { index: i, field: f }); });
    }

    // Function sinks: a parameter compared with msg.value, or stored into a price field
    const functionSinks = new Map<string, number>();
    for (const fn of extractFunctions(body)) {
      fn.params.forEach((p, i) => {
        if (!p || functionSinks.has(fn.name)) return;
        const direct = new RegExp(`\\bmsg\\.value\\s*(?:==|!=|>=|<=|>|<)\\s*${escapeRegExp(p)}\\b|\\b${escapeRegExp(p)}\\s*(?:==|!=|>=|<=|>|<)\\s*msg\\.value`);
        // P stored into a price field: `f = P`, `x.f = P`, `m[k].f = P`, or a struct `f: P`
        const stored = [...priceFields.keys()].some(f =>
          new RegExp(`(?:^|[^\\w])${escapeRegExp(f)}(?:\\[[^\\]]*\\])?\\s*=\\s*${escapeRegExp(p)}\\b|${escapeRegExp(f)}\\s*:\\s*${escapeRegExp(p)}\\b`).test(fn.body));
        if (direct.test(fn.body) || stored) functionSinks.set(fn.name, i);
      });
    }

    // Record function sinks for the TS pass (not struct sinks: TS never builds a Solidity struct)
    for (const [name, index] of functionSinks) sinks.push({ name, index, compareLine: anyCompareLine, solFile: file.rel });

    // (B) an ether value assigned to a price field (covers `PRICE = 25 ether`, `x.price = 25 ether`)
    for (let i = startLine - 1; i <= endLine - 1 && i < maskedLines.length; i++) {
      if (!live(i) || !ETHER_VALUE.test(maskedLines[i])) continue;
      if ([...priceFields.keys()].some(f => new RegExp(`\\b${escapeRegExp(f)}\\s*[:=]`).test(maskedLines[i]))) add(i);
    }
    // (C) an ether literal passed at a sink's index (a list(...) call, or a struct literal)
    const callSinks: Array<{ name: string; index: number; struct?: { field: string } }> = [
      ...[...functionSinks].map(([name, index]) => ({ name, index })),
      ...[...structSinks].map(([name, s]) => ({ name, index: s.index, struct: { field: s.field } })),
    ];
    for (const sink of callSinks) {
      const callRe = new RegExp(`\\b${escapeRegExp(sink.name)}\\s*\\(`, 'g');
      let call: RegExpExecArray | null;
      while ((call = callRe.exec(body))) {
        if (/function\s+$/.test(body.slice(Math.max(0, call.index - 12), call.index))) continue; // the definition, not a call
        const open = call.index + call[0].length - 1;
        const close = matchDelim(body, open, '(', ')');
        if (close < 0) continue;
        const args = splitTopLevel(body.slice(open + 1, close));
        let argText = args[sink.index] ?? '';
        if (sink.struct && args.length === 1 && args[0].includes('{')) {
          argText = new RegExp(`\\b${escapeRegExp(sink.struct.field)}\\s*:\\s*([^,}]*)`).exec(args[0])?.[1] ?? '';
        }
        if (ETHER_VALUE.test(argText)) add(lineOfIndex(masked, contract.start + open) - 1);
      }
    }
  }

  return { findings, sinks };
}

/** TS/JS side of rule 1: a call that passes an 18-decimal value at a Solidity price sink's index */
function crossLanguagePrices(file: ScannedFile, sinks: Map<string, PriceSink>): Finding[] {
  if (!JS_EXT.has(file.ext) || sinks.size === 0) return [];
  const masked = maskCode(file.text);
  const findings: Finding[] = [];
  const flagged = new Set<number>();
  for (const [name, sink] of sinks) {
    const callRe = new RegExp(`\\.${escapeRegExp(name)}\\s*\\(`, 'g');
    let call: RegExpExecArray | null;
    while ((call = callRe.exec(masked))) {
      const open = call.index + call[0].length - 1;
      const close = matchDelim(masked, open, '(', ')');
      if (close < 0) continue;
      const arg = splitTopLevel(masked.slice(open + 1, close))[sink.index];
      if (!arg || !TS_ETHER_ARG.test(arg)) continue;
      const line = lineOfIndex(file.text, call.index);
      if (flagged.has(line)) continue;
      flagged.add(line);
      findings.push(etherFinding(
        file, line - 1,
        `${name}() stores this as a price compared with msg.value (${sink.solFile}:${sink.compareLine}). On Hedera msg.value is in tinybars, so a price in 18-decimal units never matches a real payment.`,
        file.isTest ? 'warning' : 'blocker',
      ));
    }
  }
  return findings;
}

// --- Rule 2: hedera/open-mint -------------------------------------------------

const MINTS = /\bmintToken\s*\(|\b_mint\s*\(/;
const ONLY_MODIFIER = /\bonly[A-Z]\w*/;
const ACCESS_IN_BODY = /\brequire\s*\(\s*msg\.sender\s*==|\brequire\s*\(\s*_msgSender\s*\(\s*\)\s*==|\bif\s*\(\s*msg\.sender\s*!=[^;{}]*\)\s*\{?\s*revert\b|\b_checkRole\s*\(|\bhasRole\s*\(|\b_checkOwner\s*\(/;

/** A mint in a mock/test contract is an example, not a production risk: info, not blocker */
function isMockOrTest(rel: string): boolean {
  const lower = rel.toLowerCase();
  return /(^|\/)(mocks?|test)\//.test(lower) || /mock[^/]*\.sol$/.test(lower);
}

function gitRootCommit(facts: ProjectFacts): string | null {
  if (!facts.isGitRepo) return null;
  try {
    const out = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: facts.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const roots = out.split('\n').filter(Boolean);
    return roots.length ? roots[roots.length - 1] : null;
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
  const mock = isMockOrTest(file.rel);
  let rootVersion: string | null | undefined;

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
      rule: 'hedera/open-mint', area: 'authority', severity: mock ? 'info' : 'blocker', source: 'deterministic',
      title: 'Anyone can mint this token',
      message: `\`${fn.name}\` is ${fn.visibility} and mints with no access control, so any address can create new supply.${mock ? ' (In a mock/test file — likely an example.)' : ''}${note}`,
      fix: "Restrict it (onlyOwner or a role check), or remove it if minting should go through your server's signer. If the contract holds the token's supply key, this is the only thing standing between users and unlimited supply.",
      file: file.rel, line: declLine, evidence: maskLine(file.lines[declLine - 1]),
    });
  }
  return findings;
}

// --- Rule 3: hedera/token-create-contradicts-map ------------------------------

type TokenType = 'fungible' | 'nft';
type SupplyType = 'finite' | 'infinite';
/** One decided value (symbol, decimals, …) read from a token-creation site, with its line */
export interface TokenFieldValue { value: string | number; line: number; }

/**
 * The irreversible decisions a token-creation site makes, read from literals only.
 * Shared by the scan rule (hedera/token-create-contradicts-map) and the Claude Code
 * hook (ask before an edit sets one of these). Tokens with no symbol literal are skipped.
 */
export interface TokenDecisions {
  symbol: string;
  symbolLine: number;
  decimals?: TokenFieldValue;
  type?: TokenFieldValue;        // 'fungible' | 'nft'
  supply_type?: TokenFieldValue; // 'finite' | 'infinite'
  max_supply?: TokenFieldValue;  // smallest-unit string
  /** Key roles the creation sets (admin, supply, freeze, …), each with its line */
  keys: Array<{ role: string; line: number }>;
}

/** TS/JS key setters → map key role */
const KEY_SETTERS: Array<[string, string]> = [
  ['setAdminKey', 'admin'], ['setKycKey', 'kyc'], ['setFreezeKey', 'freeze'], ['setWipeKey', 'wipe'],
  ['setSupplyKey', 'supply'], ['setFeeScheduleKey', 'fee_schedule'], ['setPauseKey', 'pause'], ['setMetadataKey', 'metadata'],
];
/** Solidity HTS TokenKey keyType bit → map key role */
const KEYTYPE_ROLE: Record<string, string> = {
  '1': 'admin', '2': 'kyc', '4': 'freeze', '8': 'wipe', '16': 'supply', '32': 'fee_schedule', '64': 'pause', '128': 'metadata',
};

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

/** Decided values of every `new TokenCreateTransaction()` in a TS/JS source */
function tsTokenDecisions(text: string): TokenDecisions[] {
  const masked = maskCode(text, true);
  const out: TokenDecisions[] = [];
  const re = /\bnew\s+TokenCreateTransaction\s*\(\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const start = m.index;
    const slice = statementSlice(text, start);
    const at = (mm: RegExpExecArray) => lineOfIndex(text, start + mm.index);
    const sym = setterPatterns.symbol.exec(slice);
    if (!sym) continue; // no symbol literal: skip
    const token: TokenDecisions = { symbol: sym[1], symbolLine: at(sym), keys: [] };
    let mm: RegExpExecArray | null;
    if ((mm = setterPatterns.decimals.exec(slice))) token.decimals = { value: Number(mm[1]), line: at(mm) };
    if ((mm = setterPatterns.type.exec(slice))) token.type = { value: TOKEN_TYPE[mm[1]], line: at(mm) };
    if ((mm = setterPatterns.supplyType.exec(slice))) token.supply_type = { value: SUPPLY_TYPE[mm[1]], line: at(mm) };
    if ((mm = setterPatterns.maxSupply.exec(slice))) token.max_supply = { value: mm[1] ?? mm[2], line: at(mm) };
    for (const [setter, role] of KEY_SETTERS) {
      const km = new RegExp(`\\.${setter}\\s*\\(`).exec(slice);
      if (km) token.keys.push({ role, line: at(km) });
    }
    out.push(token);
  }
  return out;
}

/** Decided values of a Solidity HTS token creation (literal symbol + decimals + keyType entries) */
function solidityTokenDecisions(text: string): TokenDecisions[] {
  const masked = maskCode(text, true);
  const sym = /\b\w+\.symbol\s*=\s*["']([^"']+)["']/.exec(masked);
  if (!sym) return [];
  const token: TokenDecisions = { symbol: sym[1], symbolLine: lineOfIndex(text, sym.index), keys: [] };
  const call = /\bcreate(?:Fungible|NonFungible)Token\b/.exec(masked);
  if (call) {
    const braceOpen = masked.indexOf('{', call.index);
    const argOpen = masked.indexOf('(', call.index + call[0].length);
    const realOpen = braceOpen >= 0 && braceOpen < argOpen ? masked.indexOf('(', matchDelim(masked, braceOpen, '{', '}')) : argOpen;
    const close = realOpen >= 0 ? matchDelim(masked, realOpen, '(', ')') : -1;
    if (realOpen >= 0 && close > realOpen) {
      const decimals = splitTopLevel(masked.slice(realOpen + 1, close))[2]?.trim();
      if (decimals && /^\d+$/.test(decimals)) token.decimals = { value: Number(decimals), line: lineOfIndex(text, realOpen) };
    }
  }
  const keyRe = /\bkeyType\s*:\s*(\d+)/g;
  let km: RegExpExecArray | null;
  while ((km = keyRe.exec(masked))) {
    const role = KEYTYPE_ROLE[km[1]];
    if (role) token.keys.push({ role, line: lineOfIndex(text, km.index) });
  }
  return [token];
}

/** The irreversible token decisions a source makes (literals only). `ext` is the file extension. */
export function tokenDecisions(text: string, ext: string): TokenDecisions[] {
  if (ext === '.sol') return solidityTokenDecisions(text);
  if (JS_EXT.has(ext)) return tsTokenDecisions(text);
  return [];
}

function compareTokenToMap(created: TokenDecisions, map: ProductionMap, file: ScannedFile): Finding[] {
  const entries = Object.entries(map.tokens);
  const match = entries.find(([, t]) => t.symbol === created.symbol) ?? entries.find(([name]) => name === created.symbol);

  if (!match) {
    if (entries.length === 0) return [];
    const declared = entries.map(([name, t]) => t.symbol ?? name).join(', ');
    return [{
      rule: 'hedera/token-create-not-in-map', area: 'authority', severity: 'warning', source: 'deterministic',
      title: 'This creates a token the map does not declare',
      message: `This creates token ${created.symbol}, which apix.yaml does not declare (it declares ${declared}).`,
      fix: 'Add it to apix.yaml, or use the symbol the map already records.',
      file: file.rel, line: created.symbolLine, evidence: maskLine(file.lines[created.symbolLine - 1]),
    }];
  }

  const [, mapToken] = match;
  const findings: Finding[] = [];
  const fixed = ' These are fixed when a token is created.';
  const mismatch = (field: string, line: number, codeValue: string | number, mapValue: string | number, isFixed: boolean) =>
    findings.push({
      rule: 'hedera/token-create-contradicts-map', area: 'authority', severity: 'blocker', source: 'deterministic',
      title: `This creates a token with a ${field} the map contradicts`,
      message: `This creates token ${created.symbol} with ${field} ${codeValue}, but apix.yaml records ${field} ${mapValue}.` + (isFixed ? fixed : ''),
      fix: 'If the map is right, change the code. If this is an intended change, update apix.yaml in the same commit (a token that already exists cannot change this; it would be a new token).',
      file: file.rel, line, evidence: maskLine(file.lines[line - 1]),
    });

  if (mapToken.symbol !== undefined && mapToken.symbol !== created.symbol) mismatch('symbol', created.symbolLine, created.symbol, mapToken.symbol, false);
  if (mapToken.decimals !== undefined && created.decimals && mapToken.decimals !== created.decimals.value) mismatch('decimals', created.decimals.line, created.decimals.value, mapToken.decimals, true);
  if (mapToken.type !== undefined && created.type && mapToken.type !== created.type.value) mismatch('type', created.type.line, created.type.value, mapToken.type, true);
  if (mapToken.supply_type !== undefined && created.supply_type && mapToken.supply_type !== created.supply_type.value) mismatch('supply_type', created.supply_type.line, created.supply_type.value, mapToken.supply_type, true);
  if (mapToken.max_supply !== undefined && created.max_supply && stripLeadingZeros(mapToken.max_supply) !== stripLeadingZeros(String(created.max_supply.value))) mismatch('max_supply', created.max_supply.line, created.max_supply.value, mapToken.max_supply, false);

  return findings;
}

function tokenCreateVsMap(file: ScannedFile, map: ProductionMap | null): Finding[] {
  if (!map) return [];
  const findings: Finding[] = [];
  for (const created of tokenDecisions(file.text, file.ext)) findings.push(...compareTokenToMap(created, map, file));
  return findings;
}

// ---------------------------------------------------------------------------

export function agentRunRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const findings: Finding[] = [];
  const rootCommit = gitRootCommit(facts);
  const loaded = loadMap(facts.root);
  const map = loaded.found && loaded.map ? loaded.map : null; // invalid map: skip silently (map validate reports it)
  const priceSinks = new Map<string, PriceSink>();

  // Pass 1: Solidity — open mints, in-contract ether prices, and the price sinks
  for (const file of files) {
    if (file.isEnv || file.ext !== '.sol') continue;
    findings.push(...openMint(file, facts, rootCommit));
    const { findings: ef, sinks } = solidityPrices(file);
    findings.push(...ef);
    for (const sink of sinks) if (!priceSinks.has(sink.name)) priceSinks.set(sink.name, sink);
    findings.push(...tokenCreateVsMap(file, map));
  }

  // Pass 2: TS/JS — cross-language ether prices and map drift
  for (const file of files) {
    if (file.isEnv || file.ext === '.sol') continue;
    findings.push(...crossLanguagePrices(file, priceSinks));
    findings.push(...tokenCreateVsMap(file, map));
  }

  return findings;
}
