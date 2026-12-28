// src/agent-rules/checklist.ts
//
// Quick win 1: the expert checklist APIX writes into the coding agent's rules
// file (AGENTS.md / CLAUDE.md / Cursor rules). Written for agents: short,
// imperative, and specific enough to change what they generate.

export const RULES_VERSION = 5;

// HBAR unit guidance below follows Hedera's EVM decimals reference:
// https://docs.hedera.com/evm/differences/hbar-decimals
export const CHECKLIST = `## Web3 production rules (maintained by APIX)

This project moves real value on-chain. Mistakes here are irreversible and cost money,
so follow these rules for any code that touches keys, tokens, contracts or payments.

### Keys
- Never write a private key, seed phrase or mnemonic in code, tests, fixtures or docs.
- Private keys live only in server-side environment variables or a key store. Never use a
  public env prefix (NEXT_PUBLIC_, VITE_, REACT_APP_, EXPO_PUBLIC_) for anything secret.
- Never read or parse a private key in browser code. Sign in an API route or server action,
  and add \`import "server-only"\` to every module that loads a key.
- Accounts that must sign EVM transactions need ECDSA (secp256k1) keys:
  use \`PrivateKey.generateECDSA()\`; the plain \`generate()\` creates an ED25519 key.
- Never log a key or print it in an error. Show at most the first 6 characters.

### Authority (who can mint, upgrade, pause, move funds)
- Do not give admin, supply, wipe, freeze, pause or KYC keys to the deployer or operator
  key by default. Ask which role should hold each key; leave a key unset if nobody needs it.
- Admin and upgrade powers go to a threshold key or multisig, never a single key.
- Upgradeable contracts need a timelock on upgrades. Never transfer ownership or grant an
  admin role to an address you were not explicitly given.
- An API route that mints, transfers or signs must check authentication and authorization
  first, and must rate-limit. No "temporary" unauthenticated admin routes.
- Agents and bots that hold or move funds get an explicit limit (amount per day, allowed
  recipients). Never give an automated component unlimited spend.

### Decisions
- Before changing a token key, decimals, supply type, unit or token id, read apix.yaml.
  If the change is intended and apix.yaml records that value, update it in the same commit
  and say so. Only use fields apix.yaml already supports, and run
  \`npx --no-install apix map validate\` after editing it.
- Write caveats and limitations (who can call it, what was not tested, assumptions) into a
  code comment next to the code, the PR description or apix.yaml \`caveats:\`, never only in chat.

### Hedera specifics
- For any Hedera behaviour you are not sure of (fees, keys, HTS, accounts, EVM differences),
  look it up in Hedera's docs before writing code: the hedera-docs MCP (search_hedera) if it
  is configured, otherwise docs.hedera.com. Don't rely on Ethereum habits or memory.
- Inside Solidity on Hedera, \`msg.value\`, \`address.balance\` and \`call{value: ...}\` are in
  tinybars (8 decimals): 1 HBAR = 1e8. \`1 ether\` is 1e18 tinybars, which is 10^10 HBAR.
  Price in tinybars (\`25 * 1e8\` for 25 HBAR), never \`25 ether\`. The JSON-RPC relay takes
  weibars (18 decimals) and converts them to tinybars before the EVM runs, so convert only
  at that client boundary.
- Test payable and HTS code on Solo (Hedera's local network) or testnet, not only on Hardhat's
  in-process network: local Hardhat or Foundry tests use Ethereum units and have no HTS
  precompile, so they pass with \`ether\` amounts and HTS calls that fail on Hedera.
- A native \`TransferTransaction\` to a contract does not run its receive()/fallback().
  To pay a contract and run its logic, use \`ContractExecuteTransaction().setPayableAmount()\`.
- Fees follow HIP-1261 (Simple Fees). Do not hardcode fee amounts in contracts or code;
  estimate them (mirror node \`POST /api/v1/network/fees\` or the SDK) and set
  \`setMaxTransactionFee\` deliberately.
- Read state from the mirror node, but expect a few seconds of lag after a transaction:
  poll with a timeout, never assume the record is there immediately.
- Make every write idempotent: a double click or a retry must not mint or pay twice.

### Mainnet
- Never run anything against mainnet without an explicit human confirmation.
- Before touching keys, roles, tokens or contracts, run \`npx --no-install apix verify\` (it
  runs scan, map validate and check and gives one verdict; runs only the APIX CLI installed
  in this project and never downloads anything) and fix every blocker. Never run plain
  \`npx apix\`: an unrelated npm package uses that name.
- Do not silence a finding with \`apix-ignore\` unless a human asked.
`;
