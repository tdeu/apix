// src/mcp/server.ts
//
// `apix mcp`: a local MCP server (stdio) that exposes APIX's checks as
// read-only tools, so any coding agent (Claude Code, Codex, Cursor...) can ask
// "is this safe?" and "what does the map allow?" while it builds.
//
// Every tool calls the same functions as the CLI and returns the same JSON as
// its --json output, after a one-line text verdict. Nothing here writes files,
// sends transactions or reads private keys, and every path stays inside one
// root directory.

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Finding, ScanSummary } from '../scan/types';
import { NetworkName, ChainAdapter } from '../chain/adapter';
import { maskSecrets, maskSecretsDeep } from '../utils/secrets';

export interface ApixMcpOptions {
  /** The only directory the tools may read (and its subfolders) */
  root: string;
  /** APIX version reported to the client */
  version: string;
  /** Chain reader for apix_check; tests inject a fixture-backed one */
  adapterFor?: (network: NetworkName) => ChainAdapter;
}

/** What a tool returns to the agent: a short verdict first, then the JSON */
interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export class OutsideRootError extends Error {}

/**
 * Resolve a tool's `directory` argument inside the root. Absolute paths and
 * anything that ends up outside the root (../, or a symlink pointing out) are
 * refused rather than silently clamped.
 */
export function resolveInRoot(root: string, directory?: string): string {
  const realRoot = fs.realpathSync(path.resolve(root));
  if (directory === undefined || directory === '' || directory === '.') return realRoot;
  if (path.isAbsolute(directory)) {
    throw new OutsideRootError(`"${directory}" is an absolute path. Pass a path relative to the project root (${realRoot}).`);
  }
  const target = path.resolve(realRoot, directory);
  if (!fs.existsSync(target)) {
    throw new OutsideRootError(`"${directory}" does not exist inside the project root (${realRoot}).`);
  }
  const relative = path.relative(realRoot, fs.realpathSync(target));
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new OutsideRootError(`"${directory}" is outside the project root (${realRoot}). APIX's MCP server only reads inside the folder it was started in (or --root).`);
  }
  return fs.realpathSync(target);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** "2 blockers, 1 warning: <title> (file:line); ..." for agents that only read text */
export function verdict(label: string, summary: ScanSummary, findings: Finding[]): string {
  const counts = [plural(summary.blocker, 'blocker'), plural(summary.warning, 'warning')];
  if (summary.info > 0) counts.push(`${summary.info} info`);
  if (findings.length === 0) return `${label}: no problems found (${counts.join(', ')}).`;
  const top = findings.slice(0, 5).map(f => {
    const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
    return `${f.severity.toUpperCase()} ${f.title}${where}`;
  });
  const more = findings.length > top.length ? `; and ${findings.length - top.length} more` : '';
  const advice = summary.blocker > 0 ? ' Blockers must be fixed before mainnet.' : '';
  return `${label}: ${counts.join(', ')}: ${top.join('; ')}${more}.${advice}`;
}

function result(summaryLine: string, payload: unknown): ToolResult {
  // Findings are already masked by the rules; this also masks any configured
  // secret (HEDERA_PRIVATE_KEY, API keys) that could appear in a message
  const safe = maskSecretsDeep(payload);
  return {
    content: [
      { type: 'text', text: maskSecrets(summaryLine) },
      { type: 'text', text: JSON.stringify(safe, null, 2) },
    ],
  };
}

function failure(error: unknown): ToolResult {
  const message = maskSecrets(error instanceof Error ? error.message : String(error));
  return { content: [{ type: 'text', text: `APIX could not run this check: ${message}` }], isError: true };
}

async function guarded(run: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    return failure(error);
  }
}

const directoryArg = z
  .string()
  .optional()
  .describe('Folder to check, relative to the project root. Omit it for the root itself.');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

export function createApixMcpServer(options: ApixMcpOptions): McpServer {
  const server = new McpServer({ name: 'apix', version: options.version });
  const root = options.root;

  server.registerTool(
    'apix_scan',
    {
      title: 'APIX scan',
      description:
        'Check the project for leaked private keys, secrets in browser-exposed variables, keys in browser code or git history, and common Hedera mistakes. ' +
        'Call after changing code that handles keys, env variables or Hedera transactions, and before finishing a task. Blockers must be fixed before mainnet.',
      inputSchema: { directory: directoryArg },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ directory }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { runScan } = await import('../scan');
      const scan = runScan(dir);
      return result(verdict('apix scan', scan.summary, scan.findings), scan);
    }),
  );

  server.registerTool(
    'apix_map_validate',
    {
      title: 'APIX map validate',
      description:
        'Validate apix.yaml, the production map that declares who holds each token key and each contract admin or upgrade right, and review it for authority risks. ' +
        'Call after editing apix.yaml or before changing keys, roles, tokens or contracts.',
      inputSchema: { directory: directoryArg },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ directory }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { validateMap } = await import('../map');
      const validation = validateMap(dir);
      const line = validation.valid
        ? verdict('apix map validate', validation.summary, validation.findings)
        : `apix map validate: ${validation.found ? 'the map is invalid' : 'no map found'}: ${validation.errors.map(e => `${e.message}${e.line ? ` (line ${e.line})` : ''}`).join('; ')}`;
      return result(line, validation);
    }),
  );

  server.registerTool(
    'apix_map_schema',
    {
      title: 'APIX map schema',
      description: 'Return the JSON Schema of apix.yaml. Call before writing or editing a production map, so the map you write is valid.',
      inputSchema: {},
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async () => guarded(async () => {
      const { jsonSchema } = await import('../map');
      return result('apix map schema: the JSON Schema of apix.yaml follows.', jsonSchema());
    }),
  );

  server.registerTool(
    'apix_map',
    {
      title: 'APIX map',
      description:
        'Return the parsed production map (holders, tokens, contracts): who may mint, freeze, pause or upgrade what. ' +
        'Call before writing code that creates tokens, assigns keys or roles, or upgrades contracts, so the code matches what the team declared.',
      inputSchema: { directory: directoryArg },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ directory }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { loadMap } = await import('../map');
      const loaded = loadMap(dir);
      if (!loaded.found) {
        return result('apix map: no map. This project has no apix.yaml, so no authority rules are declared yet.', { found: false, map: loaded.rel });
      }
      if (!loaded.map) {
        const errors = loaded.errors.map(e => `${e.message}${e.line ? ` (line ${e.line})` : ''}`).join('; ');
        return result(`apix map: ${loaded.rel} is invalid: ${errors}`, { found: true, valid: false, map: loaded.rel, errors: loaded.errors });
      }
      const m = loaded.map;
      const line = `apix map: ${plural(Object.keys(m.holders).length, 'holder')}, ${plural(Object.keys(m.tokens).length, 'token')}, ${plural(Object.keys(m.contracts).length, 'contract')} declared in ${loaded.rel}.`;
      return result(line, { found: true, valid: true, map: loaded.rel, content: m });
    }),
  );

  server.registerTool(
    'apix_check',
    {
      title: 'APIX check',
      description:
        'Compare apix.yaml with the ledger, through public Hedera mirror node reads (no keys, no transactions), and report every difference. ' +
        'It also asks HashScan\'s verification service (Sourcify, one public GET per contract) whether each contract\'s source is verified (info only). ' +
        'Call before a mainnet launch or after changing keys or roles on-chain. Anything that cannot be read is reported, never counted as a match.',
      inputSchema: {
        directory: directoryArg,
        network: z.enum(['testnet', 'mainnet']).describe('Network to read: testnet or mainnet.'),
      },
      annotations: { ...READ_ONLY, openWorldHint: true },
    },
    async ({ directory, network }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { runCheck, checkJson } = await import('../check');
      const outcome = await runCheck(dir, network, options.adapterFor?.(network));
      const line = outcome.kind === 'checked'
        ? verdict(`apix check (${network})`, outcome.result.summary, outcome.result.findings)
        : `apix check (${network}): the map is missing or invalid, nothing was read: ${outcome.errors.map(e => e.message).join('; ')}`;
      return result(line, checkJson(outcome));
    }),
  );

  server.registerTool(
    'apix_verify',
    {
      title: 'APIX verify',
      description:
        'Answer "is this safe to ship?" with one verdict: run scan (repo), map validate, then check (public mirror-node reads, plus HashScan source verification as info), and report every blocker and warning grouped into code, map and chain. ' +
        'Call before finishing a task that touched Hedera code, keys, roles or the map, and before a mainnet launch. Read-only; no keys, no transactions. A step that cannot read is a blocker, never a pass.',
      inputSchema: {
        directory: directoryArg,
        network: z
          .enum(['testnet', 'mainnet'])
          .optional()
          .describe("Network the chain step reads: testnet or mainnet. Omit it for the map's first network; with no network the chain step is skipped, not failed."),
      },
      annotations: { ...READ_ONLY, openWorldHint: true },
    },
    async ({ directory, network }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { runVerify, verifyJson } = await import('../verify');
      const adapter = network ? options.adapterFor?.(network) : undefined;
      const res = await runVerify(dir, { network, adapter });
      const v = res.verdict;
      const where = res.network ? ` (${res.network})` : '';
      const warn = v.warnings ? `, ${plural(v.warnings, 'warning')}` : '';
      const line = v.verified
        ? `apix verify${where}: Verified: no blockers${warn}.`
        : `apix verify${where}: Not verified: ${plural(v.blockers.total, 'blocker')} (${v.blockers.code} code, ${v.blockers.map} map, ${v.blockers.chain} chain)${warn}. Blockers must be fixed before mainnet.`;
      return result(line, verifyJson(res));
    }),
  );

  server.registerTool(
    'apix_brief',
    {
      title: 'APIX brief',
      description:
        'Return the recorded decisions and caveats: what apix.yaml declares — project, networks, each token\'s symbol/decimals/supply/treasury/keys/ids, the caveats, contracts and holders, and the last check counts. ' +
        'Call at the start of a task, before writing code that creates tokens or sets keys, so you build on what the team already decided. Read-only; public structure only, never a key.',
      inputSchema: { directory: directoryArg },
      annotations: { ...READ_ONLY, openWorldHint: false },
    },
    async ({ directory }) => guarded(async () => {
      const dir = resolveInRoot(root, directory);
      const { buildBrief } = await import('../agent-rules/brief');
      const brief = buildBrief(dir);
      const line = brief ?? 'apix brief: no brief available (apix.yaml could not be read).';
      return result(line, { brief: brief ?? '' });
    }),
  );

  return server;
}

/** Start the server on stdio (what `apix mcp` runs) */
export async function startStdioServer(options: ApixMcpOptions): Promise<void> {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = createApixMcpServer(options);
  await server.connect(new StdioServerTransport());
}
