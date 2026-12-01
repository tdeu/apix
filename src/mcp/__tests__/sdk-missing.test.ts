import { isMcpSdkMissing, mcpSdkMissingMessage, MCP_SDK } from '../sdk-missing';

const notFound = (spec: string, code = 'MODULE_NOT_FOUND') =>
  Object.assign(new Error(`Cannot find module '${spec}'\nRequire stack:\n- /app/dist/mcp/server.js`), { code });

describe('apix mcp without the MCP SDK (APIX-86)', () => {
  it('recognises the SDK itself missing, by subpath, in CommonJS and ESM form', () => {
    expect(isMcpSdkMissing(notFound(`${MCP_SDK}/server/mcp.js`))).toBe(true);
    expect(isMcpSdkMissing(notFound(`${MCP_SDK}/server/stdio.js`, 'ERR_MODULE_NOT_FOUND'))).toBe(true);
  });

  it('does not mistake another missing module, or another error, for it', () => {
    expect(isMcpSdkMissing(notFound('protobufjs/minimal.js'))).toBe(false);
    expect(isMcpSdkMissing(notFound(`${MCP_SDK}-extra`))).toBe(false);
    expect(isMcpSdkMissing(new Error(`Cannot find module '${MCP_SDK}'`))).toBe(false); // no code: not a resolution failure
    expect(isMcpSdkMissing(undefined)).toBe(false);
  });

  it('says how to install it, in the project or through npx', () => {
    const message = mcpSdkMissingMessage();
    expect(message).toContain(`npm install --save-dev ${MCP_SDK}`);
    expect(message).toContain(`npx -y -p apix-hedera@next -p ${MCP_SDK}@1 apix mcp`);
  });
});
