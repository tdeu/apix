/**
 * The MCP SDK is an optional peer dependency (APIX-86): it brings an HTTP
 * server stack (express, ajv and more) that `apix mcp` does not use over
 * stdio, so it is not part of the default install. `apix mcp` loads it on
 * demand; when it is missing, this explains how to add it.
 */
export const MCP_SDK = '@modelcontextprotocol/sdk';

/** True when `error` is Node failing to resolve the MCP SDK itself (not some other missing module). */
export function isMcpSdkMissing(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | undefined;
  if (!e || (e.code !== 'MODULE_NOT_FOUND' && e.code !== 'ERR_MODULE_NOT_FOUND')) return false;
  // The SDK itself or one of its subpaths ('…/sdk' or '…/sdk/server/mcp.js'), not a package that merely starts with its name
  return typeof e.message === 'string' && /Cannot find (?:module|package) '@modelcontextprotocol\/sdk(?:\/[^']*)?'/.test(e.message);
}

export function mcpSdkMissingMessage(): string {
  return [
    `apix mcp needs the MCP SDK (${MCP_SDK}), which is not installed with APIX by default.`,
    'Add it next to APIX in your project:',
    `  npm install --save-dev ${MCP_SDK}@1`,
    'or start the server with npx, which fetches both:',
    `  npx -y -p apix-hedera@next -p ${MCP_SDK}@1 apix mcp`,
    'Setup for Claude Code, Codex and Cursor: docs/mcp.md.',
  ].join('\n');
}
