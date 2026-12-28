// src/scan/rules/hedera.ts
//
// Quick win 2: Hedera mistakes that coding agents make and testnet rarely
// catches. Each rule points at a documented Hedera behaviour:
// https://docs.hedera.com/evm/development/troubleshooting
// https://hedera.com/blog/hip-1261-a-developer-guide-to-simple-fees

import { RawFinding as Finding } from '../types';
import { ProjectFacts, ScannedFile } from '../files';
import { maskLine } from './secrets';

// Real imports only (at the start of a line), not SDK names quoted in docs or strings
const HEDERA_SDK_IMPORT = /^\s*(?:import\s[^;]*?from\s*['"]@(?:hashgraph|hiero-ledger)\/sdk['"]|(?:const|let|var)\s[^=]+=\s*require\(\s*['"]@(?:hashgraph|hiero-ledger)\/sdk['"]\s*\))/m;
const ECDSA_ALTERNATIVE = /PrivateKey\.(?:generateECDSA|fromStringECDSA)\s*\(|ECDSA_SECP256K1|['"]ECDSA['"]/;
const EIGHTEEN_DECIMALS = /\bparseEther\s*\(|\bformatEther\s*\(|\b(?:parseUnits|formatUnits)\s*\([^)]*,\s*18\s*\)|\b1e18\b|10n?\s*\*\*\s*18n?\b|1_000_000_000_000_000_000/;
const ED25519_KEY_CREATION = /PrivateKey\.(?:generateED25519|generate|fromStringED25519)\s*\(/;
const HBAR_TRANSFER = /\.addHbarTransfer\s*\(/;
const CONTRACT_REFERENCE = /\bContractId\b|\bcontractId\b|CONTRACT_ID/;
export const HTS_PRECOMPILE = /0x167\b|IHederaTokenService|HederaTokenService|HTS_PRECOMPILE/;
// A literal value sent with a token-service call that creates a token (the fee changed under HIP-1261)
const LITERAL_VALUE = /\{\s*value\s*:\s*\d[\d_]*(?:\s*(?:\*|e)\s*[\d_]+)?\s*\}/;
export const HTS_CREATE_CALL = /create(?:Fungible|NonFungible)Token(?:WithCustomFees)?\b|HTS_PRECOMPILE|IHederaTokenService\(|address\(0x167\)/;
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#)/;

function lineFindings(
  file: ScannedFile,
  pattern: RegExp,
  build: (line: string, index: number) => Finding,
): Finding[] {
  const findings: Finding[] = [];
  file.lines.forEach((line, index) => {
    if (!COMMENT_LINE.test(line) && pattern.test(line)) findings.push(build(line, index));
  });
  return findings;
}

/** Native HBAR has 8 decimals (tinybars); the JSON-RPC relay boundary uses 18 (weibars).
 *  Inside the EVM, msg.value / balances are tinybars — only the relay client is 18-decimal. */
function decimalMix(file: ScannedFile): Finding[] {
  if (file.ext === '.sol' || !HEDERA_SDK_IMPORT.test(file.text)) return [];
  return lineFindings(file, EIGHTEEN_DECIMALS, (line, index) => ({
    rule: 'hedera/decimals-8-vs-18',
    area: 'hedera',
    severity: 'warning',
    source: 'deterministic',
    title: 'HBAR amounts mixed between 8 and 18 decimals',
    message: 'This file uses the Hedera SDK (HBAR in tinybars, 8 decimals) and an 18-decimal conversion (JSON-RPC relay weibars). Mixing them is an off-by-10^10 error.',
    fix: 'Keep one unit per code path: Hbar/Hbar.fromTinybars for SDK calls, 18 decimals only at the JSON-RPC relay boundary, and convert explicitly there.',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
}

/** EVM tooling only signs with ECDSA (secp256k1) keys */
function ed25519WithEvm(file: ScannedFile, facts: ProjectFacts): Finding[] {
  // Code that branches between ED25519 and ECDSA on purpose is not the mistake
  if (!facts.usesEvm || file.ext === '.sol' || ECDSA_ALTERNATIVE.test(file.text)) return [];
  return lineFindings(file, ED25519_KEY_CREATION, (line, index) => ({
    rule: 'hedera/ed25519-with-evm',
    area: 'hedera',
    severity: file.isTest ? 'info' : 'warning',
    source: 'deterministic',
    title: 'ED25519 key in a project that uses the EVM',
    // apix-ignore (rule text)
    message: 'This creates or loads an ED25519 key (PrivateKey.generate() is ED25519 too), but the project uses EVM tooling, which only signs with ECDSA. The account will hold HBAR and tokens but cannot send EVM transactions.',
    fix: 'Use PrivateKey.generateECDSA() / fromStringECDSA() for accounts that must sign EVM transactions. An account key cannot simply be switched later without a key update.',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
}

/** A native CryptoTransfer credits a contract without running receive()/fallback() */
function hbarTransferToContract(file: ScannedFile): Finding[] {
  if (file.ext === '.sol' || !/TransferTransaction/.test(file.text) || !CONTRACT_REFERENCE.test(file.text)) return [];
  const matches = lineFindings(file, HBAR_TRANSFER, (line, index) => ({
    rule: 'hedera/hbar-transfer-skips-receive',
    area: 'hedera',
    severity: 'warning',
    source: 'deterministic',
    title: 'HBAR transfer that may skip contract code',
    message: 'This file sends HBAR with a native TransferTransaction and also works with a contract. If the recipient is a contract, its receive()/fallback() logic does not run: the balance changes, the contract never knows.',
    fix: 'To pay a contract and run its logic, call a payable function with ContractExecuteTransaction().setPayableAmount(...).',
    file: file.rel,
    line: index + 1,
    evidence: maskLine(line),
  }));
  // One finding per file, on the credit side of the transfer when it can be told apart
  const credit = matches.find(f => !/\(\s*-|Hbar\(\s*-|negated\(\)/.test(f.evidence ?? ''));
  return matches.length ? [credit ?? matches[0]] : [];
}

/** Fees moved to HIP-1261 Simple Fees; hardcoded amounts in contracts can now fail */
function hardcodedFeeInContract(file: ScannedFile): Finding[] {
  // Contract tests (Foundry .t.sol, test/ folders) pay their own functions with literals on purpose
  if (file.ext !== '.sol' || file.isTest || /\.t\.sol$/.test(file.rel) || !HTS_PRECOMPILE.test(file.text)) return [];
  const findings: Finding[] = [];
  file.lines.forEach((line, index) => {
    if (COMMENT_LINE.test(line) || !LITERAL_VALUE.test(line) || !HTS_CREATE_CALL.test(line)) return;
    findings.push({
      rule: 'hedera/hardcoded-fee-in-contract',
      area: 'cost',
      severity: 'warning',
      source: 'deterministic',
      title: 'Token-creation fee hardcoded in a contract',
      message: 'This contract creates a token through the token service (HTS precompile) and sends a hardcoded value as the fee. Under HIP-1261 Simple Fees, token-creation fees changed, and a fixed value can fail with INSUFFICIENT_TX_FEE.',
      fix: 'Forward msg.value from the caller (estimated with the mirror node fee API or the SDK), or make the amount a parameter an admin can update; test on testnet after fee schedule changes.',
      file: file.rel,
      line: index + 1,
      evidence: maskLine(line),
    });
  });
  return findings;
}

export function hederaRules(files: ScannedFile[], facts: ProjectFacts): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.isEnv) continue;
    findings.push(...decimalMix(file));
    findings.push(...ed25519WithEvm(file, facts));
    findings.push(...hbarTransferToContract(file));
    findings.push(...hardcodedFeeInContract(file));
  }
  return findings;
}
