// src/scan/files.ts
//
// Collects the files a scan reads, plus the project facts the rules need
// (EVM usage, browser code, which files git tracks), and says honestly what
// it did not read.

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.turbo', '.vercel',
  'coverage', 'artifacts', 'cache', 'typechain-types', '.svelte-kit', 'vendor',
  '.apix', '.cache', '.parcel-cache',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.sol', '.vue', '.svelte']);
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'];
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_FILES = 5000;

export interface ScannedFile {
  /** Repo-relative path with forward slashes */
  rel: string;
  ext: string;
  text: string;
  lines: string[];
  isEnv: boolean;
  isTest: boolean;
  /** Code that ends up in the browser bundle */
  isClient: boolean;
  /** Why the file counts as browser code, in plain words */
  clientReason?: string;
  /** Next.js pages-router file that also defines server-only data functions */
  hasServerDataFunctions: boolean;
}

export interface SkippedFile {
  file: string;
  reason: 'too-large' | 'unreadable';
}

export interface Coverage {
  /** Files that looked relevant (source, contracts, env files) */
  filesFound: number;
  filesScanned: number;
  /** Files found but not read, with the reason */
  skipped: SkippedFile[];
  /** More files than the scan limit: only the first MAX_FILES were read */
  truncated: boolean;
  limits: { maxFiles: number; maxFileBytes: number };
}

export interface ProjectFacts {
  root: string;
  dependencies: Set<string>;
  /** The project talks to the Hedera EVM (Solidity, ethers, viem, hardhat, JSON-RPC relay...) */
  usesEvm: boolean;
  isVite: boolean;
  isNext: boolean;
  /** null when the directory is not a git repository */
  gitTracked: Set<string> | null;
  isGitRepo: boolean;
  /** A shallow clone (CI default) only holds recent commits: history checks are partial */
  isShallow: boolean;
}

const EVM_PACKAGES = ['ethers', 'viem', 'wagmi', 'web3', 'hardhat', '@nomicfoundation/hardhat-toolbox', '@openzeppelin/contracts', 'forge-std'];

// Built from parts so this file does not match itself
const JSON_RPC_HINT = new RegExp(['hashio\\.io', 'json-rpc' + '-relay', 'eth_send' + 'RawTransaction'].join('|'));
const USE_CLIENT = /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/;
const SERVER_ONLY = /import\s+['"]server-only['"]|['"]use server['"]/;
const SERVER_DATA_FUNCTIONS = /export\s+(?:async\s+)?function\s+(?:getServerSideProps|getStaticProps|getStaticPaths)\b|export\s+const\s+(?:getServerSideProps|getStaticProps|getStaticPaths)\b/;
const IMPORT_SPECIFIER = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;

export function isTestPath(rel: string): boolean {
  return /(^|\/)(__tests__|__mocks__|tests?|fixtures?|spec)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

function readJson(file: string): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    // tsconfig allows comments and trailing commas
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readDependencies(root: string): Set<string> {
  const deps = new Set<string>();
  const pkg = readJson(path.join(root, 'package.json'));
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const name of Object.keys(pkg?.[field] ?? {})) deps.add(name);
  }
  return deps;
}

/** tsconfig "paths" aliases, e.g. "@/*" → ["src/*"], as prefix → repo-relative directories */
function readAliases(root: string): Array<{ prefix: string; targets: string[] }> {
  const config = readJson(path.join(root, 'tsconfig.json')) ?? readJson(path.join(root, 'jsconfig.json'));
  const options = config?.compilerOptions ?? {};
  const baseUrl = (options.baseUrl ?? '.').replace(/^\.\/?/, '');
  const aliases: Array<{ prefix: string; targets: string[] }> = [];
  for (const [key, values] of Object.entries<string[]>(options.paths ?? {})) {
    if (!key.endsWith('*')) continue;
    aliases.push({
      prefix: key.slice(0, -1),
      targets: values.filter(v => v.endsWith('*')).map(v => path.posix.join(baseUrl, v.slice(0, -1).replace(/^\.\//, ''))),
    });
  }
  return aliases;
}

function gitTrackedFiles(root: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    return null;
  }
}

function isShallowClone(root: string): boolean {
  try {
    return execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) walk(abs, out);
    } else if (entry.isFile()) {
      if (entry.name.startsWith('.env') || SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(abs);
    }
  }
}

function resolveImport(from: string, specifier: string, known: Set<string>, aliases: Array<{ prefix: string; targets: string[] }>): string | null {
  let bases: string[];
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    bases = [path.posix.join(path.posix.dirname(from), specifier)];
  } else {
    const alias = aliases.find(a => specifier.startsWith(a.prefix));
    if (!alias) return null; // a package: not part of this repo
    bases = alias.targets.map(t => path.posix.join(t, specifier.slice(alias.prefix.length)));
  }
  for (const base of bases) {
    const candidates = [base, ...RESOLVE_EXTENSIONS.map(e => base + e), ...RESOLVE_EXTENSIONS.map(e => `${base}/index${e}`)];
    // "./x.js" in TypeScript sources often means "./x.ts"
    if (/\.[cm]?js$/.test(base)) candidates.push(...['.ts', '.tsx'].map(e => base.replace(/\.[cm]?js$/, e)));
    const hit = candidates.find(c => known.has(c));
    if (hit) return hit;
  }
  return null;
}

/**
 * Browser code = what a client entry point reaches through imports:
 * files marked 'use client' (Next.js App Router), pages-router pages, and a
 * Vite app's entry. Decided from the code, not from folder names.
 */
function markClientFiles(files: ScannedFile[], root: string, facts: Pick<ProjectFacts, 'isVite' | 'isNext'>): void {
  const byRel = new Map(files.map(f => [f.rel, f]));
  const known = new Set(byRel.keys());
  const aliases = readAliases(root);
  const queue: ScannedFile[] = [];

  const mark = (file: ScannedFile, reason: string) => {
    if (file.isClient || file.isEnv || file.ext === '.sol' || SERVER_ONLY.test(file.text)) return;
    file.isClient = true;
    file.clientReason = reason;
    queue.push(file);
  };

  for (const file of files) {
    if (file.isEnv || file.ext === '.sol') continue;
    if (USE_CLIENT.test(file.text)) mark(file, "marked 'use client'");
    else if (facts.isNext && /(^|\/)pages\/(?!api\/)/.test(file.rel) && !/(^|\/)pages\/_document\./.test(file.rel)) {
      mark(file, 'a Next.js page (pages router), which also renders in the browser');
    } else if (facts.isVite && !facts.isNext && /(^|\/)src\/main\.[cm]?[jt]sx?$/.test(file.rel)) {
      mark(file, 'the Vite app entry point');
    }
  }

  while (queue.length) {
    const file = queue.shift()!;
    for (const match of file.text.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1] ?? match[2] ?? match[3] ?? match[4];
      const target = specifier && resolveImport(file.rel, specifier, known, aliases);
      if (target) mark(byRel.get(target)!, `imported by browser code (${file.rel})`);
    }
  }
}

export function collectProject(rootInput: string): { facts: ProjectFacts; files: ScannedFile[]; coverage: Coverage } {
  const root = path.resolve(rootInput);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${rootInput}`);
  }

  const dependencies = readDependencies(root);
  const gitTracked = gitTrackedFiles(root);
  const isNext = dependencies.has('next');
  const isVite = dependencies.has('vite');

  const found: string[] = [];
  walk(root, found);
  found.sort();

  const files: ScannedFile[] = [];
  const skipped: SkippedFile[] = [];
  for (const abs of found.slice(0, MAX_FILES)) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    let text: string;
    try {
      if (fs.statSync(abs).size > MAX_FILE_BYTES) {
        skipped.push({ file: rel, reason: 'too-large' });
        continue;
      }
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      skipped.push({ file: rel, reason: 'unreadable' });
      continue;
    }
    files.push({
      rel,
      ext: path.extname(abs),
      text,
      lines: text.split(/\r?\n/),
      isEnv: path.basename(abs).startsWith('.env'),
      isTest: isTestPath(rel),
      isClient: false,
      hasServerDataFunctions: SERVER_DATA_FUNCTIONS.test(text),
    });
  }

  markClientFiles(files, root, { isVite, isNext });

  const usesEvm =
    EVM_PACKAGES.some(name => dependencies.has(name)) ||
    files.some(f => f.ext === '.sol') ||
    files.some(f => !f.isTest && JSON_RPC_HINT.test(f.text));

  return {
    facts: { root, dependencies, usesEvm, isVite, isNext, gitTracked, isGitRepo: gitTracked !== null, isShallow: gitTracked !== null && isShallowClone(root) },
    files,
    coverage: {
      filesFound: found.length,
      filesScanned: files.length,
      skipped,
      truncated: found.length > MAX_FILES,
      limits: { maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES },
    },
  };
}

/** An "apix-ignore" comment on the line or the line above */
export function hasIgnoreComment(file: ScannedFile, line: number): boolean {
  const index = line - 1;
  return /apix-ignore/.test(file.lines[index] ?? '') || /apix-ignore/.test(file.lines[index - 1] ?? '');
}
