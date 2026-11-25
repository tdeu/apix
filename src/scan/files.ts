// src/scan/files.ts
//
// Collects the files a scan reads, plus the project facts the rules need
// (EVM usage, client-side code, which files git tracks).

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.turbo', '.vercel',
  'coverage', 'artifacts', 'cache', 'typechain-types', '.svelte-kit', 'vendor',
  '.apix', '.cache', '.parcel-cache',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.sol', '.vue', '.svelte']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 5000;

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
}

const EVM_PACKAGES = ['ethers', 'viem', 'wagmi', 'web3', 'hardhat', '@nomicfoundation/hardhat-toolbox', '@openzeppelin/contracts', 'forge-std'];

// Built from parts so this file does not match itself
const JSON_RPC_HINT = new RegExp(['hashio\\.io', 'json-rpc' + '-relay', 'eth_send' + 'RawTransaction'].join('|'));

export function isTestPath(rel: string): boolean {
  return /(^|\/)(__tests__|__mocks__|tests?|fixtures?|spec)\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

function isClientFile(rel: string, text: string, facts: Pick<ProjectFacts, 'isVite' | 'isNext'>): boolean {
  if (/^\s*['"]use client['"]/m.test(text)) return true;
  if (/(^|\/)api\//.test(rel) || /(^|\/)(server|backend|scripts?)\//.test(rel)) return false;
  if (/(^|\/)pages\//.test(rel)) return true;
  if (/(^|\/)(components|hooks)\//.test(rel)) return true;
  if (facts.isVite && !facts.isNext && /(^|\/)src\//.test(rel)) return true;
  return false;
}

function readDependencies(root: string): Set<string> {
  const deps = new Set<string>();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[field] ?? {})) deps.add(name);
    }
  } catch {
    // No package.json, or unreadable: the rules simply see no dependencies
  }
  return deps;
}

function gitTrackedFiles(root: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    return null;
  }
}

function walk(root: string, dir: string, out: string[]): void {
  if (out.length >= MAX_FILES) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) walk(root, abs, out);
    } else if (entry.isFile()) {
      const isEnv = entry.name.startsWith('.env');
      if (isEnv || SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(abs);
    }
  }
}

export function collectProject(rootInput: string): { facts: ProjectFacts; files: ScannedFile[] } {
  const root = path.resolve(rootInput);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${rootInput}`);
  }

  const dependencies = readDependencies(root);
  const gitTracked = gitTrackedFiles(root);
  const isNext = dependencies.has('next');
  const isVite = dependencies.has('vite');

  const paths: string[] = [];
  walk(root, root, paths);

  const files: ScannedFile[] = [];
  for (const abs of paths) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const rel = path.relative(root, abs).split(path.sep).join('/');
    const base = path.basename(abs);
    files.push({
      rel,
      ext: path.extname(abs),
      text,
      lines: text.split(/\r?\n/),
      isEnv: base.startsWith('.env'),
      isTest: isTestPath(rel),
      isClient: isClientFile(rel, text, { isVite, isNext }),
    });
  }

  const usesEvm =
    EVM_PACKAGES.some(name => dependencies.has(name)) ||
    files.some(f => f.ext === '.sol') ||
    files.some(f => !f.isTest && JSON_RPC_HINT.test(f.text));

  return {
    facts: { root, dependencies, usesEvm, isVite, isNext, gitTracked, isGitRepo: gitTracked !== null },
    files,
  };
}

/** Lines may opt out of a rule with an "apix-ignore" comment on the line or the line above */
export function isSuppressed(file: ScannedFile, index: number): boolean {
  return /apix-ignore/.test(file.lines[index] ?? '') || /apix-ignore/.test(file.lines[index - 1] ?? '');
}
