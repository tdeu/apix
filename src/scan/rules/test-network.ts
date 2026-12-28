// src/scan/rules/test-network.ts
//
// APIX-80: "green locally, red on-chain". Hardhat's in-process network (and
// Foundry's local EVM) run with Ethereum semantics: msg.value in wei and no
// HTS precompile at 0x167. Payable or HTS code tested only there passes with
// `25 ether` prices and HTS calls that fail on Hedera (the APIX-56 agent runs
// shipped exactly that with green tests).
//
// The rule fires when a project has payable or HTS Solidity AND contract tests
// AND no Hedera network anywhere for those tests. It never fires when it cannot
// read the setup reliably (network URLs or chain ids from env vars or code,
// spread or imported network objects, `--network $VAR`, `${ENV}` RPC endpoints):
// a false "you never test on Hedera" is worse than a missed one.
//
// Foundry: `forge test` always executes in a local EVM, even with --fork-url
// or an [rpc_endpoints] fork to a Hedera relay (Solo docs: "tests run in a
// local EVM that loads accounts, code and storage from the relay"). A Hedera
// fork therefore does not count as tested on Hedera: it gets an info finding
// (hedera/fork-tests-without-hedera-network) instead of the warning. Only a
// Hardhat Hedera network in the same tree or a `forge script --broadcast` to
// a Hedera endpoint silences it.
//
// Endpoints (checked Dec 2026):
//   Solo JSON-RPC relay: http://localhost:37546, chain id 298 (Solo 0.63+; 7546 before)
//     https://docs.hedera.com/networks/localnet, https://solo.hiero.org/docs/using-solo/endpoints/
//   Mainnet 295 / testnet 296 / previewnet 297, relays https://<network>.hashio.io/api
//     https://docs.hedera.com/hedera/tutorials/more-tutorials/json-rpc-connections

import * as fs from 'fs';
import * as path from 'path';
import { RawFinding as Finding } from '../types';
import { ProjectFacts, ScannedFile } from '../files';
import { maskLine } from './secrets';
import { maskCode, matchDelim, splitTopLevel } from './agent-run';
import { HTS_PRECOMPILE, HTS_CREATE_CALL } from './hedera';

export const RULE_ID = 'hedera/tests-without-hedera-network';
/** Info sibling: Foundry tests forked from Hedera, which still run in a local EVM */
export const FORK_RULE_ID = 'hedera/fork-tests-without-hedera-network';

/** Mainnet, testnet, previewnet, Solo / local node */
const HEDERA_CHAIN_IDS = new Set([295, 296, 297, 298]);
/** A JSON-RPC URL that reaches Hedera: Hashio, the relay port (Solo 37546, older 7546), or a provider URL naming Hedera */
const HEDERA_URL = /hashio\.io|:3?7546\b|hedera|hiero|hashgraph|arkhia/i;
/** A network name that clearly means Hedera (used only when the config defining it cannot be read) */
const HEDERA_NETWORK_NAME = /solo|hedera|hashio|previewnet|testnet|mainnet|localnet|localnode/i;
const DYNAMIC_VALUE = /^\$|\$\{/;
/** In test code: a Hedera URL inside a string, or the Hedera SDK pointed at a network */
const HEDERA_IN_TEST = /['"`]https?:\/\/[^'"`\s]*(?:hashio\.io|:3?7546\b|hedera|hiero|arkhia)|\bClient\.(?:forTestnet|forMainnet|forPreviewnet|forLocalNode|forName|forNetwork)\s*\(/i;
/** A command line that runs the contract tests */
const TEST_COMMAND = /hardhat\s+test\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/;

const HARDHAT_CONFIG = /(^|\/)hardhat\.config\.[cm]?[jt]s$/;
const TEST_SOURCE = new Set(['.ts', '.js', '.mjs', '.cjs', '.tsx', '.jsx', '.sol']);

export const MESSAGE =
  "These tests run with Ethereum semantics and cannot catch Hedera unit or HTS errors (prices in tinybars, the HTS precompile). Run them against Solo (Hedera's local network) or testnet.";

const dirOf = (rel: string): string => {
  const dir = path.posix.dirname(rel);
  return dir === '.' ? '' : `${dir}/`;
};
const under = (rel: string, dir: string): boolean => rel.startsWith(dir);
/** Vendored dependencies (Foundry lib/, forge-std, OpenZeppelin copies) are not the project's code */
const isVendored = (rel: string): boolean => /(^|\/)lib\//.test(rel);
const isSolTest = (file: ScannedFile): boolean => /\.t\.sol$/.test(file.rel);
const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

function readText(abs: string): string | null {
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

// --- (a) payable or HTS Solidity --------------------------------------------

/** A Solidity function, receive, fallback or constructor that is payable (not `address payable` params or returns) */
function hasPayableFunction(masked: string): boolean {
  const re = /\b(?:function\s+[A-Za-z_]\w*|receive|fallback|constructor)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const close = matchDelim(masked, re.lastIndex - 1, '(', ')');
    if (close < 0) return false;
    let j = close + 1;
    while (j < masked.length && masked[j] !== '{' && masked[j] !== ';') j++;
    // Interface declarations (ending in ;) do not hold value themselves
    if (masked[j] === '{' && /\bpayable\b/.test(masked.slice(close + 1, j).replace(/\breturns\s*\([^)]*\)/g, ''))) return true;
    re.lastIndex = close + 1;
  }
  return false;
}

/** Why this contract file needs Hedera semantics, or null */
function hederaSensitive(file: ScannedFile): string | null {
  if (file.ext !== '.sol' || file.isTest || isSolTest(file) || isVendored(file.rel)) return null;
  const masked = maskCode(file.text, true); // comments out, strings kept (import paths)
  if (HTS_PRECOMPILE.test(masked) || HTS_CREATE_CALL.test(masked)) return `HTS precompile use in ${file.rel}`;
  if (hasPayableFunction(masked)) return `a payable function in ${file.rel}`;
  return null;
}

// --- Commands that run the tests (package.json, Makefile, justfile, CI) -------

function commandSources(root: string, dirs: string[]): string[] {
  const texts: string[] = [];
  for (const dir of new Set(['', ...dirs])) {
    const base = path.join(root, dir);
    const pkg = readText(path.join(base, 'package.json'));
    if (pkg) {
      try {
        const scripts = (JSON.parse(pkg) as { scripts?: Record<string, unknown> }).scripts ?? {};
        texts.push(...Object.values(scripts).filter((s): s is string => typeof s === 'string'));
      } catch { /* unreadable package.json: no scripts to read */ }
    }
    for (const name of ['Makefile', 'makefile', 'justfile', 'Justfile']) {
      const text = readText(path.join(base, name));
      if (text) texts.push(...text.split(/\r?\n/));
    }
  }
  const workflows = path.join(root, '.github', 'workflows');
  try {
    for (const name of fs.readdirSync(workflows)) {
      if (!/\.ya?ml$/.test(name)) continue;
      const text = readText(path.join(workflows, name));
      if (text) texts.push(...text.split(/\r?\n/));
    }
  } catch { /* no workflows */ }
  return texts;
}

type Verdict = 'hedera' | 'dynamic' | 'none';
const combine = (verdicts: Verdict[]): Verdict =>
  verdicts.includes('hedera') ? 'hedera' : verdicts.includes('dynamic') ? 'dynamic' : 'none';

// --- Hardhat ---------------------------------------------------------------

/** Literal string value at the start of `s`, or null when it is not a plain literal */
function literalString(s: string): string | null {
  const m = s.match(/^(['"`])((?:\\.|(?!\1)[^\\])*)\1/);
  if (!m || (m[1] === '`' && m[2].includes('${'))) return null;
  return m[2];
}

/** What one entry of `networks: { ... }` says */
function networkEntry(name: string, body: string): Verdict {
  // The in-process network, even with a Hedera chain id, still has Ethereum semantics
  if (name === 'hardhat' || /\btype\s*:\s*['"]edr/.test(body)) return 'none';
  const url = body.match(/\burl\s*:\s*/);
  const chain = body.match(/\bchainId\s*:\s*([^,}\s]+)/);
  const chainLiteral = chain && /^(?:0x[0-9a-f]+|\d+)$/i.test(chain[1]) ? Number(chain[1]) : null;
  if (chainLiteral !== null && HEDERA_CHAIN_IDS.has(chainLiteral)) return 'hedera';
  if (!url) return 'none';
  const value = literalString(body.slice(url.index! + url[0].length));
  if (value === null) return 'dynamic'; // url from process.env, configVariable(), vars.get()...
  if (HEDERA_URL.test(value)) return 'hedera';
  return chain && chainLiteral === null ? 'dynamic' : 'none';
}

interface HardhatNetworks { verdict: Verdict; names: Map<string, Verdict>; line: number; }

/**
 * Reads the networks a Hardhat config defines. Static object literals only:
 * networks spread from or assigned to another value, or a config that spreads
 * another object in with no networks key of its own, count as dynamic.
 */
function hardhatNetworks(text: string): HardhatNetworks {
  const masked = maskCode(text, true);
  const names = new Map<string, Verdict>();
  const key = /\bnetworks\s*:\s*/.exec(masked);
  const exportLine = /module\.exports|export\s+default|defineConfig\s*\(/.exec(masked);
  const line = lineAt(text, key?.index ?? exportLine?.index ?? 0);
  if (!key) {
    const dynamic = /\bnetworks\b/.test(masked) || /\.\.\.\s*[A-Za-z_$]/.test(masked);
    return { verdict: dynamic ? 'dynamic' : 'none', names, line };
  }
  const open = key.index + key[0].length;
  if (masked[open] !== '{') return { verdict: 'dynamic', names, line };
  const close = matchDelim(masked, open, '{', '}');
  if (close < 0) return { verdict: 'dynamic', names, line };
  const verdicts: Verdict[] = [];
  for (const part of splitTopLevel(masked.slice(open + 1, close))) {
    const entry = part.trim();
    if (!entry) continue;
    const m = entry.match(/^['"]?([\w-]+)['"]?\s*:\s*([\s\S]*)$/);
    if (!m) { verdicts.push('dynamic'); continue; } // ...spread, shorthand
    const verdict = m[2].startsWith('{') ? networkEntry(m[1], m[2]) : m[1] === 'hardhat' ? 'none' : 'dynamic';
    names.set(m[1], verdict);
    verdicts.push(verdict);
  }
  return { verdict: combine(verdicts), names, line };
}

/** `hardhat test --network X` / HARDHAT_NETWORK=X in the commands */
function hardhatCommandNetworks(commands: string[], names: Map<string, Verdict>): Verdict {
  const verdicts: Verdict[] = [];
  for (const command of commands) {
    const selected: string[] = [];
    if (TEST_COMMAND.test(command)) {
      for (const m of command.matchAll(/--network(?:\s+|=)(\S+)/g)) selected.push(m[1]);
    }
    for (const m of command.matchAll(/HARDHAT_NETWORK\s*[:=]\s*(\S+)/g)) selected.push(m[1]);
    for (const raw of selected) {
      const name = raw.replace(/^['"]|['";]+$/g, '');
      if (DYNAMIC_VALUE.test(name)) verdicts.push('dynamic');
      else if (names.has(name)) verdicts.push(names.get(name)!);
      else if (!/^hardhat|^localhost$/i.test(name) && HEDERA_NETWORK_NAME.test(name)) verdicts.push('hedera');
    }
  }
  return combine(verdicts);
}

function hardhatMajor(root: string, dir: string): number | null {
  for (const base of [dir, '']) {
    const pkg = readText(path.join(root, base, 'package.json'));
    if (!pkg) continue;
    try {
      const data = JSON.parse(pkg) as Record<string, Record<string, string> | undefined>;
      const version = data.devDependencies?.hardhat ?? data.dependencies?.hardhat;
      const major = version?.match(/(\d+)/);
      if (major) return Number(major[1]);
    } catch { /* ignore */ }
  }
  return null;
}

export function hardhatFix(configRel: string, major: number | null): string {
  const type = major !== null && major >= 3 ? 'type: "http", ' : '';
  return [
    `Add a Hedera network to the networks of ${configRel} (accounts come from environment variables; never put a key in the file):`,
    '    networks: {',
    `      solo: { ${type}url: "http://127.0.0.1:37546", chainId: 298, accounts: process.env.SOLO_PRIVATE_KEY ? [process.env.SOLO_PRIVATE_KEY] : [] },`,
    `      testnet: { ${type}url: "https://testnet.hashio.io/api", chainId: 296, accounts: process.env.HEDERA_TESTNET_PRIVATE_KEY ? [process.env.HEDERA_TESTNET_PRIVATE_KEY] : [] },`,
    '    },',
    `  then run: npx hardhat test --network solo (or --network testnet). Solo 0.62 and earlier use port 7546; \`solo deployment config ports\` shows the real ports.${type ? '' : ' Hardhat 3 also needs type: "http" on each network.'}`,
  ].join('\n');
}

// --- Foundry -----------------------------------------------------------------

/** What foundry.toml says about RPC endpoints (comments ignored) */
function foundryConfig(text: string): { verdict: Verdict; aliases: Map<string, Verdict> } {
  const aliases = new Map<string, Verdict>();
  const verdicts: Verdict[] = [];
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s#.*$|^#.*$/, '').trim();
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) { section = header[1].trim(); continue; }
    const kv = line.match(/^([\w-]+)\s*=\s*['"]([^'"]*)['"]/);
    if (!kv) continue;
    const [, key, value] = kv;
    const isEndpoint = section === 'rpc_endpoints' || /^(?:eth_rpc_url|fork_url)$/.test(key);
    if (!isEndpoint) continue;
    const verdict: Verdict = DYNAMIC_VALUE.test(value) ? 'dynamic' : HEDERA_URL.test(value) ? 'hedera' : 'none';
    if (section === 'rpc_endpoints') aliases.set(key, verdict);
    verdicts.push(verdict);
  }
  return { verdict: combine(verdicts), aliases };
}

/** `forge test --fork-url X` / `-f X` / `--rpc-url X` in the commands */
function forgeCommandNetworks(commands: string[], aliases: Map<string, Verdict>): Verdict {
  const verdicts: Verdict[] = [];
  for (const command of commands) {
    if (!/forge\s+test\b/.test(command)) continue;
    for (const m of command.matchAll(/(?:--fork-url|--rpc-url|\s-f)(?:\s+|=)(\S+)/g)) {
      const value = m[1].replace(/^['"]|['";]+$/g, '');
      if (DYNAMIC_VALUE.test(value)) verdicts.push('dynamic');
      else if (HEDERA_URL.test(value)) verdicts.push('hedera');
      else verdicts.push(aliases.get(value) ?? 'none');
    }
  }
  return combine(verdicts);
}

/** `forge script ... --broadcast` to a Hedera endpoint: the flows really run on Hedera */
function forgeBroadcastsToHedera(commands: string[], aliases: Map<string, Verdict>): boolean {
  return commands.some(command => /forge\s+script\b/.test(command) && /--broadcast\b/.test(command) &&
    [...command.matchAll(/(?:--fork-url|--rpc-url|\s-f)(?:\s+|=)(\S+)/g)].some(m => {
      const value = m[1].replace(/^['"]|['";]+$/g, '');
      return HEDERA_URL.test(value) || aliases.get(value) === 'hedera';
    }));
}

/** vm.createSelectFork / createFork / rpcUrl in Foundry tests: a literal URL or an [rpc_endpoints] alias */
function forgeTestForks(tests: ScannedFile[], aliases: Map<string, Verdict>): Verdict {
  const verdicts: Verdict[] = [];
  for (const file of tests) {
    const masked = maskCode(file.text, true);
    for (const m of masked.matchAll(/\bvm\.(?:createSelectFork|createFork|rpcUrl)\s*\(\s*([^,)]*)/g)) {
      const value = literalString(m[1].trim());
      if (value === null) verdicts.push('dynamic'); // vm.envString(...), a variable
      else if (HEDERA_URL.test(value)) verdicts.push('hedera');
      else verdicts.push(aliases.get(value) ?? 'none');
    }
  }
  return combine(verdicts);
}

const RUN_ON_HEDERA = [
  '  Run the payable and HTS flows on Solo or testnet itself: add to foundry.toml',
  '    [rpc_endpoints]',
  '    solo = "http://127.0.0.1:37546"   # chain id 298 (Solo 0.62 and earlier: port 7546)',
  '    testnet = "https://testnet.hashio.io/api"   # chain id 296',
  '  then run them with forge script ... --rpc-url solo --broadcast (signing with a key from an environment variable,',
  '  never one written in foundry.toml), or test them with Hardhat: npx hardhat test --network solo.',
];

export const FOUNDRY_FIX = [
  'forge test always runs in Foundry\'s local EVM, even with --fork-url, so a fork alone does not test Hedera semantics.',
  ...RUN_ON_HEDERA,
].join('\n');

export const FORK_MESSAGE =
  'These fork tests load Hedera state but still run with Ethereum semantics, so they cannot catch Hedera unit or HTS errors. Also run the payable and HTS flows on Solo or testnet.';

export const FORK_FIX = [
  'Keep the fork tests for Hedera state.',
  ...RUN_ON_HEDERA,
].join('\n');

// --- The rule ----------------------------------------------------------------

/** Test files mention a Hedera endpoint or fork in code: they pick their own network */
function testsChooseNetwork(tests: ScannedFile[], hardhat: boolean): Verdict {
  const verdicts: Verdict[] = [];
  for (const file of tests) {
    const masked = maskCode(file.text, true);
    if (HEDERA_IN_TEST.test(masked)) verdicts.push('hedera');
    // Hardhat: vm.createSelectFork / createFork (Hardhat 3 Solidity tests), or network.connect(<not a literal>).
    // Foundry forks are read by forgeTestForks instead.
    else if (hardhat && /\bvm\.(?:createSelectFork|createFork)\s*\(|network\.connect\(\s*(?![)'"`{])/.test(masked)) verdicts.push('dynamic');
  }
  return combine(verdicts);
}

export function testNetworkRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const sensitive = files.map(f => ({ file: f, why: hederaSensitive(f) })).filter(s => s.why !== null);
  if (!sensitive.length) return [];

  const findings: Finding[] = [];
  const configs = files.filter(f => HARDHAT_CONFIG.test(f.rel) && !isVendored(f.rel));
  // A Foundry project is a folder with a foundry.toml, found from its .t.sol tests
  const solTests = files.filter(f => isSolTest(f) && !isVendored(f.rel));
  const foundryDirs = new Set<string>();
  for (const test of solTests) {
    let dir = dirOf(test.rel);
    for (;;) {
      if (fs.existsSync(path.join(facts.root, dir, 'foundry.toml'))) { foundryDirs.add(dir); break; }
      if (!dir) break;
      dir = dirOf(dir.slice(0, -1));
    }
  }
  const commands = commandSources(facts.root, [...configs.map(c => dirOf(c.rel)), ...foundryDirs]);
  const why = (dir: string): string | undefined => sensitive.find(s => under(s.file.rel, dir))?.why ?? undefined;
  /** Hardhat projects that do run on a Hedera network: they cover a Foundry project in the same tree */
  const hederaHardhatDirs: string[] = [];

  for (const config of configs) {
    const dir = dirOf(config.rel);
    if (hardhatNetworks(config.text).verdict === 'hedera') hederaHardhatDirs.push(dir);
    const reason = why(dir);
    if (!reason) continue;
    // Tests Hardhat runs: test/ (or tests/, or a literal paths.tests), and Hardhat 3 .t.sol tests outside a Foundry project
    const custom = [...config.text.matchAll(/\btests\s*:\s*['"]\.?\/?([^'"]+)['"]/g)].map(m => `${dir}${m[1].replace(/\/?$/, '/')}`);
    const testDirs = [`${dir}test/`, `${dir}tests/`, ...custom];
    const tests = files.filter(f => !isVendored(f.rel) && TEST_SOURCE.has(f.ext) &&
      (testDirs.some(d => under(f.rel, d)) || (isSolTest(f) && under(f.rel, dir) && ![...foundryDirs].some(d => d.length >= dir.length && under(f.rel, d)))));
    if (!tests.length) continue;

    const networks = hardhatNetworks(config.text);
    const verdict = combine([networks.verdict, hardhatCommandNetworks(commands, networks.names), testsChooseNetwork(tests, true)]);
    if (verdict !== 'none') continue;

    findings.push({
      rule: RULE_ID,
      area: 'hedera',
      severity: 'warning',
      source: 'deterministic',
      title: "Payable or HTS code tested only on Hardhat's in-process network",
      message: `${MESSAGE} Found ${reason}, ${tests.length} contract test file${tests.length === 1 ? '' : 's'}, and no Hedera network in ${config.rel} or the test scripts.`,
      fix: hardhatFix(config.rel, hardhatMajor(facts.root, dir)),
      file: config.rel,
      line: networks.line,
      evidence: maskLine(config.lines[networks.line - 1] ?? ''),
    });
  }

  for (const dir of foundryDirs) {
    const reason = why(dir);
    if (!reason) continue;
    const tests = solTests.filter(f => under(f.rel, dir));
    const tomlRel = `${dir}foundry.toml`;
    const toml = foundryConfig(readText(path.join(facts.root, tomlRel)) ?? '');
    // Something does run on Hedera: a Hardhat Hedera network in the same tree, or a forge script broadcast
    if (hederaHardhatDirs.some(d => under(dir, d) || under(d, dir)) || forgeBroadcastsToHedera(commands, toml.aliases)) continue;
    const verdict = combine([toml.verdict, forgeCommandNetworks(commands, toml.aliases), forgeTestForks(tests, toml.aliases), testsChooseNetwork(tests, false)]);
    if (verdict === 'dynamic') continue;
    if (verdict === 'hedera') {
      // forge test with a Hedera fork still executes locally (Solo docs: "tests run in a local EVM
      // that loads accounts, code and storage from the relay"): Hedera state, Ethereum semantics
      findings.push({
        rule: FORK_RULE_ID,
        area: 'hedera',
        severity: 'info',
        source: 'deterministic',
        title: "Payable or HTS code tested only on a Hedera fork in Foundry's local EVM",
        // foundry.toml is not a scanned file, so the id hashes this message: keep it constant
        message: FORK_MESSAGE,
        fix: FORK_FIX,
        file: tomlRel,
        evidence: `${reason}; ${tests.length} Foundry test file${tests.length === 1 ? '' : 's'}`,
      });
      continue;
    }
    findings.push({
      rule: RULE_ID,
      area: 'hedera',
      severity: 'warning',
      source: 'deterministic',
      title: "Payable or HTS code tested only in Foundry's local EVM",
      // foundry.toml is not a scanned file, so the id hashes this message: keep it free of counts
      message: `${MESSAGE} No Hedera RPC endpoint is set in ${tomlRel}, the test scripts or the tests.`,
      fix: FOUNDRY_FIX,
      file: tomlRel,
      evidence: `${reason}; ${tests.length} Foundry test file${tests.length === 1 ? '' : 's'}`,
    });
  }
  return findings;
}
