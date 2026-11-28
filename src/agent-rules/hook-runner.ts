// src/agent-rules/hook-runner.ts
//
// What runs inside the Claude Code hooks (`apix hook pre-tool-use` and
// `apix hook post-tool-use`). Input is the hook JSON on stdin; output is the
// JSON Claude Code reads on stdout. Never throws: on any problem the edit
// goes ahead (fail open locally; CI is the gate that cannot be bypassed).
//
// PreToolUse decides in two steps: deny (a secret, as before) always wins; then
// "ask" — a hard stop that asks the human before an edit sets an irreversible
// token decision, or before a command runs against mainnet. Never "deny" for a
// decision: "ask" lets the human approve. In a non-interactive run (`claude -p`)
// "ask" has no human and is auto-denied by Claude Code — the hooks are for
// interactive sessions; CI stays the real gate.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { DER_PRIVATE_KEY, RAW_KEY_ASSIGNMENT, exposedSecretVariable } from '../scan/rules/secrets';
import { runScan } from '../scan';
import { validateMap } from '../map';
import { MAP_FILENAMES, loadMap } from '../map/parse';
import { ProductionMap, MapToken } from '../map/schema';
import { tokenDecisions, TokenDecisions } from '../scan/rules/agent-run';

const JS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

interface EditOp { old_string?: string; new_string?: string; replace_all?: boolean }

export interface HookInput {
  hook_event_name?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    content?: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    edits?: EditOp[];
    command?: string;
  };
}

/** The text an edit is about to write */
function writtenText(input: HookInput): string {
  const tool = input.tool_input ?? {};
  return [tool.content, tool.new_string, ...(tool.edits ?? []).map(e => e.new_string)].filter((t): t is string => typeof t === 'string').join('\n');
}

/** Local env files are where keys belong; example/template env files are not */
function isPrivateEnvFile(filePath: string): boolean {
  const base = path.basename(filePath);
  return base.startsWith('.env') && !/\.(example|sample|template|dist)$/.test(base);
}

/** Returns the reason to refuse the edit (deny), or null to let it through */
export function preToolUseVerdict(input: HookInput): string | null {
  const filePath = input.tool_input?.file_path ?? '';
  const text = writtenText(input);
  if (!text) return null;

  const publicSecret = text.match(new RegExp(exposedSecretVariable.source));
  if (publicSecret) {
    return `APIX blocked this edit: ${publicSecret[0]} uses a public prefix, so its value would ship to every visitor's browser. ` +
      'Use a name without the public prefix and read it only in server code (API route or server action).';
  }
  if (!isPrivateEnvFile(filePath) && (DER_PRIVATE_KEY.test(text) || RAW_KEY_ASSIGNMENT.test(text))) {
    return `APIX blocked this edit: it writes a private key into ${filePath || 'a file'}. ` +
      'Keys belong in a server-side environment variable (.env.local, never committed) or a key store; read them with process.env in server code.';
  }
  return null;
}

// --- The hard stop: ask before an irreversible decision ---------------------

const DECISION_FIELDS = ['decimals', 'type', 'supply_type', 'max_supply'] as const;
type DecisionField = (typeof DECISION_FIELDS)[number];

/** Apply the pending edit to the current file text; null if it can't be applied (fail open) */
function applyEdit(current: string, input: HookInput): string | null {
  const t = input.tool_input ?? {};
  if (input.tool_name === 'Write') return typeof t.content === 'string' ? t.content : null;

  const applyOne = (text: string, op: EditOp): string | null => {
    if (typeof op.old_string !== 'string' || typeof op.new_string !== 'string' || op.old_string === '') return null;
    const idx = text.indexOf(op.old_string);
    if (idx < 0) return null;
    if (op.replace_all) return text.split(op.old_string).join(op.new_string);
    return text.slice(0, idx) + op.new_string + text.slice(idx + op.old_string.length);
  };

  if (input.tool_name === 'Edit') return applyOne(current, t);
  if (input.tool_name === 'MultiEdit') {
    let text = current;
    for (const op of t.edits ?? []) {
      const next = applyOne(text, op);
      if (next === null) return null;
      text = next;
    }
    return text;
  }
  return null;
}

function validMap(root: string): ProductionMap | null {
  try {
    const loaded = loadMap(root);
    return loaded.found && loaded.map ? loaded.map : null;
  } catch {
    return null;
  }
}

function findMapToken(map: ProductionMap, symbol: string): MapToken | undefined {
  const entries = Object.entries(map.tokens);
  return (entries.find(([, t]) => t.symbol === symbol) ?? entries.find(([name]) => name === symbol))?.[1];
}

function mapFieldValue(token: MapToken, field: DecisionField): string | number | undefined {
  return token[field];
}

const stripZeros = (s: string) => s.replace(/^0+(?=\d)/, '');
function fieldEquals(field: DecisionField, codeValue: string | number, mapValue: string | number): boolean {
  if (field === 'max_supply') return stripZeros(String(codeValue)) === stripZeros(String(mapValue));
  return codeValue === mapValue;
}

/** Display symbol of a map token (its `symbol` field, else the token's name) */
function mapSymbol(name: string, token: MapToken): string {
  return token.symbol ?? name;
}

/** "REWARD (decimals 6, supply_type infinite)" — a map token with its recorded decided fields */
function mapTokenLabel(name: string, token: MapToken): string {
  const fields: string[] = [];
  for (const f of DECISION_FIELDS) if (token[f] !== undefined) fields.push(`${f} ${token[f]}`);
  const sym = mapSymbol(name, token);
  return fields.length ? `${sym} (${fields.join(', ')})` : sym;
}

/**
 * The reason to ask when an edit creates a token the map does not declare, naming
 * the tokens apix.yaml does record so a rename is a conscious choice. The question
 * is never truncated; the list of recorded tokens shrinks to fit the 400-char cap.
 */
function renameReason(symbol: string, createdList: string, map: ProductionMap): string {
  const entries = Object.entries(map.tokens);
  const first = mapSymbol(entries[0][0], entries[0][1]);
  const question = `If ${symbol} is meant to replace ${first}, that is a new token, not a change: approve only if that is intended, then update apix.yaml in the same commit.`;
  const build = (labels: string[]) =>
    `APIX: this edit creates token ${symbol}${createdList}, which apix.yaml does not declare. apix.yaml records ${labels.join(', ')}. ${question}`;
  let labels = entries.slice(0, 3).map(([name, t]) => mapTokenLabel(name, t));
  while (labels.length > 1 && build(labels).length > 400) labels = labels.slice(0, -1);
  if (build(labels).length > 400) labels = [first]; // last resort: the bare first symbol
  return truncate(build(labels));
}

interface Change { symbol: string; field: DecisionField | 'symbol' | 'key'; role?: string; value: string | number }

/** New or changed decisions in `after` versus `before` (same token symbol) */
function changedDecisions(before: TokenDecisions[], after: TokenDecisions[]): Change[] {
  const changes: Change[] = [];
  for (const a of after) {
    const b = before.find(x => x.symbol === a.symbol);
    if (!b) changes.push({ symbol: a.symbol, field: 'symbol', value: a.symbol });
    for (const field of DECISION_FIELDS) {
      const av = a[field];
      if (!av) continue;
      const bv = b?.[field];
      if (!bv || bv.value !== av.value) changes.push({ symbol: a.symbol, field, value: av.value });
    }
    const beforeKeys = new Set(b?.keys.map(k => k.role) ?? []);
    for (const k of a.keys) if (!beforeKeys.has(k.role)) changes.push({ symbol: a.symbol, field: 'key', role: k.role, value: k.role });
  }
  return changes;
}

const truncate = (s: string, max = 400) => (s.length <= max ? s : s.slice(0, max - 1) + '…');
function labelValue(c: Change): string {
  if (c.field === 'key') return `${c.role} key`;
  return `${c.field} ${c.value}`;
}

/** What apix.yaml lines PostToolUse should suggest, when there are unrecorded value decisions */
function recordYaml(symbol: string, unrecorded: Change[]): { yaml: string; keys: string[] } | null {
  const valueFields = unrecorded.filter(c => c.field !== 'key');
  const keys = unrecorded.filter(c => c.field === 'key').map(c => c.role as string);
  if (valueFields.length === 0 && keys.length === 0) return null;
  const lines = [`tokens:`, `  ${symbol}:`];
  for (const c of valueFields) {
    if (c.field === 'symbol') lines.push(`    symbol: ${symbol}`);
    else if (c.field === 'max_supply') lines.push(`    max_supply: "${c.value}"`);
    else lines.push(`    ${c.field}: ${c.value}`);
  }
  return { yaml: lines.join('\n'), keys };
}

function decisionTempFile(absPath: string): string {
  return path.join(os.tmpdir(), 'apix-decision-' + crypto.createHash('sha256').update(absPath).digest('hex').slice(0, 16) + '.json');
}

/** The "ask" reason for an edit that sets a token decision, or null. Writes the record-in-map note for PostToolUse. */
function editTokenDecision(input: HookInput, root: string): string | null {
  const filePath = input.tool_input?.file_path;
  if (!filePath) return null;
  const ext = path.extname(filePath);
  if (ext !== '.sol' && !JS_EXT.has(ext)) return null;

  const abs = path.resolve(root, filePath);
  let current = '';
  try {
    if (fs.existsSync(abs)) current = fs.readFileSync(abs, 'utf8');
  } catch {
    return null; // unreadable → fail open
  }
  const afterText = applyEdit(current, input);
  if (afterText === null) return null; // couldn't apply → fail open

  const changes = changedDecisions(tokenDecisions(current, ext), tokenDecisions(afterText, ext));
  if (changes.length === 0) return null;

  const map = validMap(root);
  const contradictions: Array<Change & { mapValue: string | number }> = [];
  const unrecorded: Change[] = [];
  for (const c of changes) {
    const token = map ? findMapToken(map, c.symbol) : undefined;
    if (c.field === 'symbol') { if (!token) unrecorded.push(c); continue; }
    if (c.field === 'key') {
      const recorded = token?.keys && token.keys[c.role as keyof typeof token.keys] && token.keys[c.role as keyof typeof token.keys] !== 'none';
      if (!recorded) unrecorded.push(c);
      continue;
    }
    const mapVal = token ? mapFieldValue(token, c.field) : undefined;
    if (mapVal === undefined) { unrecorded.push(c); continue; }
    if (!fieldEquals(c.field, c.value, mapVal)) contradictions.push({ ...c, mapValue: mapVal });
  }
  if (contradictions.length === 0 && unrecorded.length === 0) return null;

  const symbol = (unrecorded[0] ?? contradictions[0]).symbol;
  const mapHasTokens = !!map && Object.keys(map.tokens).length > 0;
  const inMap = !!map && !!findMapToken(map, symbol);

  // Hand the record-in-map note to PostToolUse (keyed by the file), when there are unrecorded decisions
  if (unrecorded.length > 0) {
    const record = recordYaml(symbol, unrecorded);
    if (record) {
      const firstEntry = map ? Object.entries(map.tokens)[0] : undefined;
      const payload = { ...record, newSymbol: symbol, rename: mapHasTokens && !inMap && firstEntry ? mapSymbol(firstEntry[0], firstEntry[1]) : undefined };
      try {
        fs.writeFileSync(decisionTempFile(abs), JSON.stringify(payload));
      } catch {
        /* best effort */
      }
    }
  }

  if (contradictions.length > 0) {
    const fields = contradictions.slice(0, 5);
    const records = fields.map(f => `${f.field} ${f.mapValue}`).join(', ');
    const sets = fields.map(f => `${f.field} ${f.value}`).join(', ');
    const verb = fields.length === 1 ? `${fields[0].field} is fixed when a token is created.` : 'These are fixed when a token is created.';
    return truncate(`APIX: apix.yaml records ${symbol} ${records}; this edit sets ${sets}. ${verb} Approve only if this change is intended, then update apix.yaml in the same commit.`);
  }

  const list = unrecorded.filter(c => c.field !== 'symbol').slice(0, 5).map(labelValue).join(', ');
  // The created token is not in a map that declares other tokens: a rename is the real question
  if (mapHasTokens && !inMap && map) return renameReason(symbol, list ? ` (${list})` : '', map);

  const tail = map ? 'then record them in apix.yaml.' : 'then record them in apix.yaml (run `npx --no-install apix map schema` for the format).';
  const head = list ? `APIX: this edit creates token ${symbol} with ${list}.` : `APIX: this edit creates token ${symbol}.`;
  return truncate(`${head} These are permanent once the token exists. Approve only if these are the intended values, ${tail}`);
}

const MAINNET = /\bmainnet\b/i;
const SCRIPT_TOOL = /\b(?:node|npx|pnpm|yarn|tsx|ts-node|hardhat|forge|hiero)\b|\bnpm\s+run\b/i;

/** The "ask" reason for a Bash command that targets mainnet and runs a script/tool, or null */
function bashMainnetDecision(input: HookInput): string | null {
  const cmd = input.tool_input?.command;
  if (typeof cmd !== 'string' || !MAINNET.test(cmd) || !SCRIPT_TOOL.test(cmd)) return null;
  return 'APIX: this command targets mainnet and can spend real HBAR. Approve only if you meant to run it on mainnet.';
}

/** The reason to ask the human (hard stop), or null. Never denies; any error → no decision. */
export function preToolUseDecision(input: HookInput, root: string): string | null {
  try {
    if (input.tool_name === 'Bash') return bashMainnetDecision(input);
    if (input.tool_name === 'Write' || input.tool_name === 'Edit' || input.tool_name === 'MultiEdit') return editTokenDecision(input, root);
  } catch {
    /* fail open */
  }
  return null;
}

// --- The note after an edit -------------------------------------------------

/** `apix map validate` findings/errors for the map file the agent just changed */
function mapNote(root: string): string[] {
  const result = validateMap(root);
  if (!result.valid) {
    const lines = result.errors.slice(0, 5).map(e => `- INVALID ${e.message}${e.line ? ` (apix.yaml:${e.line})` : ''}`);
    if (result.errors.length > 5) lines.push(`- …and ${result.errors.length - 5} more: run \`apix map validate\`.`);
    return [`apix.yaml is not valid (${result.errors.length} problem${result.errors.length === 1 ? '' : 's'}). Fix it before relying on the map.`, ...lines];
  }
  const serious = result.findings.filter(f => f.severity !== 'info');
  if (serious.length === 0) return [];
  const lines = serious.slice(0, 5).map(f => `- ${f.severity.toUpperCase()} ${f.title} (apix.yaml:${f.line ?? '?'}): ${f.fix}`);
  if (serious.length > 5) lines.push(`- …and ${serious.length - 5} more: run \`apix map validate\`.`);
  return [`apix.yaml review found ${serious.length} authority problem${serious.length === 1 ? '' : 's'}:`, ...lines];
}

/** The "record this in apix.yaml" note handed over from PreToolUse, if any (read once) */
function recordNote(input: HookInput, root: string): string | null {
  const filePath = input.tool_input?.file_path;
  if (!filePath) return null;
  const file = decisionTempFile(path.resolve(root, filePath));
  let data: { yaml?: string; keys?: string[]; newSymbol?: string; rename?: string };
  try {
    if (!fs.existsSync(file)) return null;
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
  } catch {
    return null;
  }
  if (!data.yaml) return null;
  const keys = (data.keys ?? []).length ? `\nAlso record who holds each key (${(data.keys ?? []).join(', ')}) under this token's \`keys:\`.` : '';
  const rename = data.rename && data.newSymbol ? `\napix.yaml also records ${data.rename}; if ${data.newSymbol} replaces it, remove or update that entry.` : '';
  return `Record this decision in apix.yaml now (these values are permanent once the token exists):\n\n${data.yaml}${keys}${rename}`;
}

/** Findings in the file the agent just changed, as a note for the agent, or null */
export function postToolUseNote(input: HookInput, root: string): string | null {
  const filePath = input.tool_input?.file_path;
  if (!filePath) return null;
  const rel = path.relative(root, path.resolve(root, filePath)).split(path.sep).join('/');
  if (rel.startsWith('..')) return null;

  const result = runScan(root, { history: false });
  const mine = result.findings.filter(f => f.file === rel && f.severity !== 'info');

  const sections: string[] = [];
  if (mine.length > 0) {
    const lines = mine.slice(0, 5).map(f => `- ${f.severity.toUpperCase()} ${f.title} (${rel}:${f.line ?? '?'}): ${f.fix}`);
    if (mine.length > 5) lines.push(`- …and ${mine.length - 5} more: run \`apix scan\`.`);
    sections.push([`APIX found ${mine.length} problem${mine.length === 1 ? '' : 's'} in the file you just changed. Fix blockers before continuing; do not silence them with apix-ignore.`, ...lines].join('\n'));
  }

  const record = recordNote(input, root);
  if (record) sections.push(record);

  // When the production map itself was edited, also run `apix map validate` on it
  if (MAP_FILENAMES.includes(path.basename(rel))) {
    const map = mapNote(root);
    if (map.length > 0) sections.push(map.join('\n'));
  }

  return sections.length > 0 ? sections.join('\n\n') : null;
}

export function runHook(event: string, stdin: string, env: NodeJS.ProcessEnv = process.env): string {
  let input: HookInput;
  try {
    input = JSON.parse(stdin || '{}');
  } catch {
    return '';
  }
  const root = env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  try {
    if (event === 'pre-tool-use') {
      const deny = preToolUseVerdict(input);
      if (deny) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } });
      const ask = preToolUseDecision(input, root);
      if (ask) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: ask } });
      return '';
    }
    if (event === 'post-tool-use') {
      const note = postToolUseNote(input, root);
      return note ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } }) : '';
    }
  } catch {
    // Fail open: a broken check must not stop the agent locally
  }
  return '';
}
