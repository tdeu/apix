// src/scan/rules/operator-signing.ts
//
// APIX-53: two rules about *who signs a transaction*. Raised by Hedera's team in
// review — "keep the operator wallet on the backend and have users sign frontend
// transactions". A Next.js API route runs on the server, where the only Hedera
// key available is the operator's; a user's wallet lives in the browser and can
// never sign inside a route. So the server signing a user's action, or signing
// an admin action with no gate, is a real problem:
//
//   1. hedera/operator-signs-for-user — a server route transfers or associates
//      tokens for an account that came from the request. The user's wallet
//      should sign that, not the operator.
//   2. hedera/unprotected-operator-route — a server route runs an operator-only
//      admin action (create a token, mint, transfer from the treasury) with no
//      access check in front of it, so anyone who can reach the URL can spend
//      the operator's authority.
//
// Both only ever look at server routes (app/**/route.* and pages/api/**), never
// at client code or plain scripts: the point is the *server* signing. The
// heuristics are deliberately narrow — a noisy rule gets ignored (we dropped one
// that fired 72/72 with nothing wrong) — and every heuristic is explained inline.

import { RawFinding as Finding } from '../types';
import { ProjectFacts, ScannedFile } from '../files';
import { maskLine } from './secrets';

// A Next.js server endpoint: an App Router route handler (app/**/route.ts) or a
// pages-router API file (pages/api/**). These run only on the server, so the key
// that signs here is the operator's — a browser wallet cannot reach them.
const APP_ROUTER_ROUTE = /(^|\/)(src\/)?app\/.*\/route\.[cm]?[jt]sx?$/;
const PAGES_API_ROUTE = /(^|\/)(src\/)?pages\/api\/.*\.[cm]?[jt]sx?$/;

function isServerApiRoute(rel: string): boolean {
  return APP_ROUTER_ROUTE.test(rel) || PAGES_API_ROUTE.test(rel);
}

// Only consider routes that actually touch Hedera. Without this gate a plain
// REST endpoint would be judged by rules that have nothing to say about it.
// The generated managers (htsManager, consensusManager, smartContractManager)
// sign with the operator, so a route that calls one touches Hedera even when it
// imports nothing from the SDK itself (APIX-100: the consensus routes did not
// pass this gate before, so their missing access check went unreported).
const HEDERA_HINT =
  /@(?:hashgraph|hiero-ledger)\/sdk|TransferTransaction|TokenAssociateTransaction|TokenMintTransaction|TokenCreateTransaction|TopicCreateTransaction|TopicMessageSubmitTransaction|ContractCreateTransaction|ContractCreateFlow|ContractExecuteTransaction|htsManager|hts-operations|consensusManager|consensus-operations|smartContractManager|smart-contract-operations|\bAccountId\b|\bTokenId\b|\bHbar\b/;

// --- comment/string masking (so patterns never match inside a string or a
//     comment, and paren matching is reliable); preserves length and newlines ---
function maskCode(text: string): string {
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
    // inside a string: keep the delimiter, blank the contents (so a URL or a
    // regex like /^\d+\.\d+\.\d+$/ never looks like a transfer or an account)
    if (c === '\\') { out += '  '; i++; continue; }
    if (c === sc) { state = 'code'; out += c; continue; }
    out += c === '\n' ? '\n' : ' ';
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

const lineOfIndex = (text: string, index: number): number => text.slice(0, index).split('\n').length;

// --- request-derived accounts -------------------------------------------------

// Identifiers that hold request input. `req`/`request` always count; a variable
// assigned from request.json()/req.body/query joins them (one hop, no deeper).
function requestObjects(masked: string): Set<string> {
  const objs = new Set<string>(['req', 'request']);
  // An optional `: Type` annotation can sit between the name and `=`
  // (e.g. `const body: TransferTokenParams = await request.json()`).
  const assign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=;\n]+)?\s*=\s*(?:await\s+)?(?:req|request)\s*\.\s*(?:json\s*\(\s*\)|body|query|nextUrl\s*\.\s*searchParams)/g;
  let m: RegExpExecArray | null;
  while ((m = assign.exec(masked))) objs.add(m[1]);
  return objs;
}

// Names destructured straight out of the request, e.g.
//   const { fromAccountId, toAccountId } = req.body
//   const { account } = await request.json()
//   const { to } = body            // body itself a request object
function requestFields(masked: string, objs: Set<string>): Set<string> {
  const fields = new Set<string>();
  const re = /\b(?:const|let|var)\s*\{([^}]*)\}\s*(?::\s*[^=;\n]+)?\s*=\s*(?:await\s+)?([A-Za-z_$][\w$]*(?:\s*\.\s*(?:body|query|json\s*\(\s*\)))?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const rhsRoot = m[2].split('.')[0].trim();
    if (!objs.has(rhsRoot)) continue;
    for (const raw of m[1].split(',')) {
      // `a`, `a: b` (use the local name b), `a = default`
      const name = raw.split(':').pop()!.split('=')[0].trim().match(/^[A-Za-z_$][\w$]*/)?.[0];
      if (name) fields.add(name);
    }
  }
  return fields;
}

// Account field names. "from"/"sender" denote the *source* of a transfer, which
// is the unambiguous case: the operator would be signing a send out of a user's
// account (impossible without their key, or it silently pays as the operator).
const SENDER_NAME = /^(from|sender|source|payer)(account|acct|addr|address)?(id)?$/i;
const ACCOUNT_NAME =
  /(account|acct|recipient|receiver|wallet|address|payee)|^(to|from|sender|receiver|recipient|dest|destination|payer|payee)$/i;

type Role = 'sender' | 'other';

/** Request-derived accounts referenced inside a call's argument text, with roles. */
function requestAccountsIn(argText: string, objs: Set<string>, fields: Set<string>): Role[] {
  const roles: Role[] = [];
  const add = (name: string) => {
    if (!ACCOUNT_NAME.test(name)) return;
    roles.push(SENDER_NAME.test(name) ? 'sender' : 'other');
  };
  // destructured request fields used by bare name
  for (const name of fields) if (new RegExp(`\\b${name}\\b`).test(argText)) add(name);
  // member access off a request object: body.toAccountId, req.body.fromAccountId, req.query.account
  for (const obj of objs) {
    const re = new RegExp(`\\b${obj}\\b(?:\\s*\\.\\s*(?:body|query|json\\s*\\(\\s*\\)))?\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(argText))) add(m[1]);
  }
  // params.account / context.params.x / searchParams.get('account')
  let pm: RegExpExecArray | null;
  const params = /\bparams\s*\.\s*([A-Za-z_$][\w$]*)/g;
  while ((pm = params.exec(argText))) add(pm[1]);
  const sp = /searchParams\s*\.\s*get\s*\(\s*['"]([^'"]+)['"]/g;
  while ((pm = sp.exec(argText))) add(pm[1]);
  return roles;
}

// --- operations ---------------------------------------------------------------

// Calls that carry an account argument: the transfer/association itself. Matched
// so we can read the call's own parentheses and see what account flows in.
const ACCOUNT_CARRYING_OP =
  /\.\s*(?:addTokenTransfer|addHbarTransfer|addNftTransfer|transfer[A-Za-z]*|sendToken[A-Za-z]*|sendHbar[A-Za-z]*|associate[A-Za-z]*)\s*\(|\bTokenAssociateTransaction\s*\(/g;

// Does the route move value / associate at all (used by rule 2 as "treasury
// transfer")? Broader than the account-carrying set (covers `new TransferTransaction`).
const TRANSFER_PRESENT = /\bnew\s+TransferTransaction\b|\.\s*(?:addTokenTransfer|addHbarTransfer|addNftTransfer|transfer[A-Za-z]*|sendToken[A-Za-z]*|sendHbar[A-Za-z]*)\s*\(/;
const MINT_OP = /\bnew\s+TokenMintTransaction\b|\.\s*mintToken\s*\(|\.\s*mint\s*\(/;
// Creating a token or a topic spends operator HBAR but does not move existing assets.
const CREATE_OP = /\bnew\s+TokenCreateTransaction\b|\.\s*create(?:Fungible|NonFungible)?Token\s*\(/;
const TOPIC_CREATE_OP = /\bnew\s+TopicCreateTransaction\b|\.\s*createTopic\s*\(/;
// Submitting an HCS message: the operator pays and signs, also as the topic's
// submit key (APIX-92 topics default to the operator's key), so an open route
// lets anyone post as the operator.
const MESSAGE_SUBMIT_OP = /\bnew\s+TopicMessageSubmitTransaction\b|\.\s*submitMessage\s*\(/;
// Deploying or calling a contract with a state change, paid and signed by the
// operator (callContract is a read-only query and is not matched).
const CONTRACT_OP = /\bnew\s+(?:ContractCreateTransaction|ContractExecuteTransaction)\b|\bnew\s+ContractCreateFlow\b|\.\s*(?:deployContract|executeContract)\s*\(/;

/**
 * Operator actions rule 2 looks for, most serious first. spendsAuthority: it
 * mints or moves the treasury's assets (a blocker when no middleware exists);
 * the others spend operator HBAR or act under the operator's key without moving
 * existing assets (always a warning).
 */
const OPERATOR_ACTIONS: Array<{ re: RegExp; action: string; spendsAuthority: boolean }> = [
  { re: MINT_OP, action: 'mints tokens', spendsAuthority: true },
  { re: TRANSFER_PRESENT, action: 'transfers tokens or HBAR from the treasury', spendsAuthority: true },
  { re: CREATE_OP, action: 'creates a token', spendsAuthority: false },
  { re: TOPIC_CREATE_OP, action: 'creates an HCS topic', spendsAuthority: false },
  { re: MESSAGE_SUBMIT_OP, action: 'submits HCS messages (as the topic\'s submit key, when it is the operator)', spendsAuthority: false },
  { re: CONTRACT_OP, action: 'deploys or executes a contract', spendsAuthority: false },
];

// --- access checks ------------------------------------------------------------

// Something that looks like an auth/authorization gate in the route itself.
const AUTH_HINT =
  /\bauthorization\b|\bbearer\b|ADMIN_API_TOKEN|x-api-key|\bapi[_-]?key\b|getServerSession|getSession\b|\bauth\s*\(\s*\)|getToken\s*\(|currentUser\s*\(|requireAuth|requireAdmin|guardAdmin|withApiAuth|withAuth|verifyJwt|verifyToken|@?clerk|next-auth|ensureAuth|checkAuth|isAuthenticated|assertAuth/i;

const MIDDLEWARE_FILE = /(^|\/)(src\/)?middleware\.[cm]?[jt]sx?$/;

/** Is there a Next.js middleware that could cover API routes? Best effort: a
 *  middleware with no matcher runs everywhere; a matcher mentioning /api or a
 *  catch-all covers the routes. We only use this to *soften* rule 2, never to
 *  raise a finding, so a loose match here just avoids a false blocker. */
function middlewareCoversApi(files: ScannedFile[]): boolean {
  const mw = files.find(f => MIDDLEWARE_FILE.test(f.rel) && !f.isClient);
  if (!mw) return false;
  // Read the matcher from the raw text: the paths are string literals, which the
  // code mask would blank out. Comments are a negligible risk here.
  const matcher = /matcher\s*:\s*(\[[^\]]*\]|["'`][^"'`]*["'`])/.exec(mw.text);
  if (!matcher) return true; // no matcher config: middleware runs on every request
  return /\/api|\(\.\*\)|\/\(/.test(matcher[1]);
}

function hasAccessCheck(file: ScannedFile, middlewareApi: boolean): boolean {
  return middlewareApi || AUTH_HINT.test(file.text);
}

// --- rule 1: operator signs for a user ----------------------------------------

function operatorSignsForUser(file: ScannedFile, masked: string, objs: Set<string>, fields: Set<string>, authed: boolean): Finding | null {
  // An authenticated route is an intentional admin action, not a user action the
  // operator wrongly took over — rule 2 judges whether that gate is enough.
  if (authed) return null;

  let worst: { role: Role; index: number } | null = null;
  let m: RegExpExecArray | null;
  ACCOUNT_CARRYING_OP.lastIndex = 0;
  while ((m = ACCOUNT_CARRYING_OP.exec(masked))) {
    const open = masked.indexOf('(', m.index + m[0].length - 1);
    const close = open >= 0 ? matchDelim(masked, open, '(', ')') : -1;
    if (close < 0) continue;
    const roles = requestAccountsIn(masked.slice(open + 1, close), objs, fields);
    if (!roles.length) continue;
    const role: Role = roles.includes('sender') ? 'sender' : 'other';
    if (!worst || (role === 'sender' && worst.role !== 'sender')) worst = { role, index: m.index };
    if (role === 'sender') break;
  }
  if (!worst) return null;

  const line = lineOfIndex(masked, worst.index);
  const senderCase = worst.role === 'sender';
  return {
    rule: 'hedera/operator-signs-for-user',
    area: 'authority',
    // Blocker only when it is unambiguous: the sender account comes from the
    // request, so the operator is signing a send out of a user's account.
    severity: senderCase ? 'blocker' : 'warning',
    source: 'deterministic',
    title: 'The operator signs a transaction for a user',
    message: senderCase
      ? 'This server route builds a transfer whose sender account comes from the request and signs it with the operator key. The operator cannot move a user\'s tokens, and signing user transactions on the server defeats the point of a wallet.'
      : 'This server route transfers or associates tokens for an account taken from the request, signed by the operator. A user action like this should be signed by the user\'s own wallet in the browser, not by the operator on the server.',
    fix: 'Have the user\'s wallet build, sign and submit this transaction (e.g. Hedera WalletConnect / DAppConnector in the frontend). Keep the operator key for admin actions only.',
    file: file.rel,
    line,
    evidence: maskLine(file.lines[line - 1]),
  };
}

// --- rule 2: unprotected operator route ---------------------------------------

function unprotectedOperatorRoute(file: ScannedFile, masked: string, authed: boolean, middlewareExists: boolean): Finding | null {
  if (authed) return null;
  const found = OPERATOR_ACTIONS.find(op => op.re.test(masked));
  if (!found) return null;

  const match = found.re.exec(masked)!;
  const line = lineOfIndex(masked, match.index);
  // Unambiguous (blocker) only when it spends authority AND no middleware exists
  // at all; if a middleware file is present we may just not recognise its gate.
  const severity: Finding['severity'] = found.spendsAuthority && !middlewareExists ? 'blocker' : 'warning';
  const action = found.action;
  return {
    rule: 'hedera/unprotected-operator-route',
    area: 'authority',
    severity,
    source: 'deterministic',
    title: 'Operator admin action with no access check',
    message: `This server route ${action} with the operator key and has no visible access check (no Authorization/Bearer or session check, no middleware matcher). Anyone who can reach this URL can spend the operator's authority.`,
    fix: 'Require an admin credential before running the action: check `Authorization: Bearer <ADMIN_API_TOKEN>` (a server-only env var) or a server session, and refuse with a clear error when it is unset. Never ship a default token.',
    file: file.rel,
    line,
    evidence: maskLine(file.lines[line - 1]),
  };
}

export function operatorSigningRules(files: ScannedFile[], _facts: ProjectFacts): Finding[] {
  const middlewareApi = middlewareCoversApi(files);
  const middlewareExists = files.some(f => MIDDLEWARE_FILE.test(f.rel) && !f.isClient);
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.isEnv || file.isTest || !isServerApiRoute(file.rel) || !HEDERA_HINT.test(file.text)) continue;
    const masked = maskCode(file.text);
    const objs = requestObjects(masked);
    const fields = requestFields(masked, objs);
    const authed = hasAccessCheck(file, middlewareApi);

    const r1 = operatorSignsForUser(file, masked, objs, fields, authed);
    if (r1) findings.push(r1);
    const r2 = unprotectedOperatorRoute(file, masked, authed, middlewareExists);
    if (r2) findings.push(r2);
  }
  return findings;
}
