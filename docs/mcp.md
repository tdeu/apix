# APIX inside your coding agent (MCP)

`apix mcp` starts a local [MCP](https://modelcontextprotocol.io) server, so
Claude Code, Codex, Cursor, Gemini CLI or any MCP client can call APIX's checks while it
builds: "is this safe?" and "what does the map allow?", with the same results
as the CLI.

It runs on your machine over stdio. No account, no network except the public
mirror-node reads of `apix_check` and `apix_verify`, and their one public GET
per contract to HashScan's verification service (Sourcify) to report
unverified contracts (info).

## Tools

| Tool | Input | Returns |
|---|---|---|
| `apix_scan` | `directory` (optional) | Leaked keys and Hedera mistakes in the repo, as `apix scan --json` |
| `apix_map_validate` | `directory` (optional) | The production map's validation and authority review, as `apix map validate --json` |
| `apix_map_schema` | none | The JSON Schema of `apix.yaml`, so the agent writes a valid map |
| `apix_map` | `directory` (optional) | The parsed `apix.yaml` (holders, tokens, contracts), or "no map" |
| `apix_check` | `directory` (optional), `network` (`testnet` or `mainnet`) | Where the ledger disagrees with the map, as `apix check --json` |
| `apix_verify` | `directory` (optional), `network` (`testnet` or `mainnet`, optional) | One "is this safe?" verdict over scan + map + check, as `apix verify --json`. Omit `network` for the map's first (the chain step is then skipped, not failed). |
| `apix_brief` | `directory` (optional) | The recorded decisions and caveats from `apix.yaml` (project, tokens, keys, caveats, last check), as `apix brief --json` |

Every result starts with a one-line verdict (for example `apix scan: 4
blockers, 4 warnings: …`, or `apix verify (testnet): Not verified: 2 blockers
(1 code, 0 map, 1 chain)`), followed by the JSON. `apix_brief` leads with the
brief text itself.

All tools are read-only: they never write files, send transactions or read
private keys, and secrets in their output are cut to 6 characters. They only
read inside one folder, the **root**: the folder the server starts in, or
`--root <path>`. A `directory` that is absolute or leads outside the root
(`../`, a symlink) is refused.

## Setup

`apix mcp` needs the MCP SDK next to APIX. It is not part of the default
install, because it brings an HTTP server stack (express, ajv and more) that
the stdio server doesn't use: users who never run `apix mcp` don't pay for it.

Either install both in the project:

```bash
npm install --save-dev apix-hedera @modelcontextprotocol/sdk@1
```

or let `npx` fetch both each time, as the examples below do:
`npx -y -p apix-hedera -p @modelcontextprotocol/sdk@1 apix mcp`. With `-p`, `npx`
runs the `apix` command of the packages you name. Without `-p`, use
`npx apix-hedera`, never `npx apix`: an unrelated npm package uses that name.

If the SDK is missing, `apix mcp` stops with the two commands above instead of
starting.

> `@modelcontextprotocol/sdk@1` keeps the SDK on its current major version, so a
> future 2.x can't break your config. With an older APIX installed in the project,
> `npx` runs that one and the command is missing: update APIX first.

### Claude Code

From the project folder:

```bash
claude mcp add --transport stdio apix-hedera -- npx -y -p apix-hedera -p @modelcontextprotocol/sdk@1 apix mcp
```

This is for you only, in this project. To share it with your team, add
`--scope project`: Claude Code then writes it to `.mcp.json` at the project
root, which you commit:

```json
{
  "mcpServers": {
    "apix-hedera": {
      "command": "npx",
      "args": ["-y", "-p", "apix-hedera", "-p", "@modelcontextprotocol/sdk@1", "apix", "mcp"]
    }
  }
}
```

Claude Code asks for approval the first time it uses a server from
`.mcp.json`. Check it is connected with `/mcp`.

### Codex

Add the server to the project's `.codex/config.toml` (Codex reads it in
trusted projects only), or to `~/.codex/config.toml` for every project. The
Codex CLI, the IDE extension and the desktop app share this configuration.

```toml
[mcp_servers.apix-hedera]
command = "npx"
args = ["-y", "-p", "apix-hedera", "-p", "@modelcontextprotocol/sdk@1", "apix", "mcp"]
cwd = "/path/to/your/project"
```

`cwd` is the folder the server starts in, which becomes the root of the
checks: set it to your project. In the Codex app, `/mcp` shows the connected
servers.

### Cursor

Create `.cursor/mcp.json` in the project (or `~/.cursor/mcp.json` for every
project):

```json
{
  "mcpServers": {
    "apix-hedera": {
      "command": "npx",
      "args": ["-y", "-p", "apix-hedera", "-p", "@modelcontextprotocol/sdk@1", "apix", "mcp", "--root", "${workspaceFolder}"]
    }
  }
}
```

`${workspaceFolder}` is the folder that contains `.cursor/mcp.json`, so the
checks stay inside the project. Open **Customize** in the sidebar to see,
enable or disable the server; if it does not start, open the Output panel and
pick **MCP Logs**.

### Gemini CLI

Add the server under `mcpServers` in the project's `.gemini/settings.json`
(or `~/.gemini/settings.json` for every project; the project file wins):

```json
{
  "mcpServers": {
    "apix-hedera": {
      "command": "npx",
      "args": ["-y", "-p", "apix-hedera", "-p", "@modelcontextprotocol/sdk@1", "apix", "mcp"],
      "cwd": "/path/to/your/project"
    }
  }
}
```

`cwd` is the folder the server starts in, which becomes the root of the
checks: set it to your project. In a session, `/mcp` shows whether the server
is connected and lists its tools; from the shell, `gemini mcp list`.

Gemini CLI removes variables whose names contain `KEY`, `TOKEN`, `SECRET` and
similar from the environment it passes to MCP servers. `apix mcp` reads no keys,
so this changes nothing for it.

### Windows

If your client cannot start `npx` on Windows, run it through `cmd`:
`"command": "cmd"`, `"args": ["/c", "npx", "-y", "-p", "apix-hedera", "-p", "@modelcontextprotocol/sdk@1", "apix", "mcp"]`
(with `claude mcp add`: `-- cmd /c npx -y -p apix-hedera -p @modelcontextprotocol/sdk@1 apix mcp`).

## Try it

In the agent, ask: **"Check this project with APIX."** It should call
`apix_scan` and report the blockers. Ask **"Is this safe to ship?"** and it
should call `apix_verify` for one verdict over code, map and chain. To try it
on a project with planted problems, run `npm run demo:scan` in the APIX
repository and start your agent in the folder it prints.

## Troubleshooting

- **"apix mcp needs the MCP SDK".** The SDK is not installed next to APIX:
  install it, or use the `npx -p` form above.
- **The agent doesn't see the tools.** Run
  `npx -y -p apix-hedera -p @modelcontextprotocol/sdk@1 apix mcp --help`: it
  should print the command's help. Then restart the agent; most read their MCP
  configuration only at startup.
- **"outside the project root".** The agent asked for a folder outside the
  root. Start the agent in the project folder, or pass `--root`.
- **`apix_check` reports failed reads.** The public mirror node could not be
  reached. A failed read is reported as a blocker, never as a pass; try again,
  or set `APIX_MIRROR_URL_TESTNET` / `APIX_MIRROR_URL_MAINNET` to another
  mirror.

## Hedera's docs MCP

Hedera runs its own **Hedera Docs MCP Server** (`hedera-docs`), a remote
Streamable HTTP server at `https://docs.hedera.com/mcp` with no API key. Its
tools (`search_hedera`, `query_docs_filesystem_hedera`, `submit_feedback`) let
an agent look up Hedera behaviour — fees, keys, HTS, accounts, EVM differences
— straight from the official docs instead of guessing from Ethereum habits.
It is complementary to APIX: **APIX checks your project; hedera-docs answers
questions about Hedera.** Add it alongside the APIX MCP server.

- **Claude Code:** `claude mcp add --transport http --scope user hedera-docs https://docs.hedera.com/mcp`
- **Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`):
  ```json
  { "mcpServers": { "hedera-docs": { "url": "https://docs.hedera.com/mcp" } } }
  ```
- **Codex:** `codex mcp add hedera-docs --url https://docs.hedera.com/mcp`
- **Gemini CLI:** `gemini mcp add --transport http hedera-docs https://docs.hedera.com/mcp`
  (writes the project's `.gemini/settings.json`; add `--scope user` for every
  project), or by hand, with `httpUrl` (Gemini's key for Streamable HTTP;
  `url` means SSE there):
  ```json
  { "mcpServers": { "hedera-docs": { "httpUrl": "https://docs.hedera.com/mcp" } } }
  ```
