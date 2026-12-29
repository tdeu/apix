#!/usr/bin/env node

// Load environment variables from .env file
require('dotenv').config();

import { program } from 'commander';
import chalk from 'chalk';
import { APIxCLI } from './cli-core';
import { HealthChecker } from '../validation/health-checker';
import { describeIntegrations, normalizeIntegration } from '../planning/integration-types';
import { maskSecrets } from '../utils/secrets';
import { logger, LogLevel } from '../utils/logger';
import { debugLogger, LogLevel as DebugLogLevel } from '../utils/debug-logger';
import { formatter, createFormatter } from '../utils/output-formatter';

const packageJson = require('../../package.json');

/** APIX_EXPERIMENTAL=1 unlocks experimental commands (currently only compose) */
function experimentalEnabled(): boolean {
  return process.env.APIX_EXPERIMENTAL === '1';
}

/** Print the error's own message (secrets masked) and exit 1 */
function reportFailure(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`❌ ${maskSecrets(message)}`));
  process.exit(1);
}
let cli: APIxCLI;

// Initialize CLI asynchronously
let cliInitialized = false;
async function ensureCliInitialized(options: any = {}) {
  if (!cliInitialized) {
    // Set logging level before initialization to suppress startup logs
    setupLogging(options);
    
    // Temporarily suppress console output during initialization unless in debug mode
    const originalConsoleLog = console.log;
    const originalConsoleInfo = console.info;
    const originalConsoleWarn = console.warn;
    
    if (!options.debug && !options.verbose) {
      console.log = () => {};
      console.info = () => {};
      console.warn = () => {};
    }
    
    try {
      // Import and create CLI instance with suppressed output
      const { APIxCLI } = await import('./cli-core');
      cli = new APIxCLI();
      await cli.initialize();
    } finally {
      // Restore console output
      console.log = originalConsoleLog;
      console.info = originalConsoleInfo; 
      console.warn = originalConsoleWarn;
    }
    
    cliInitialized = true;
  }
}

// Setup logging and formatting based on CLI options
function setupLogging(options: any) {
  // Configure main logger based on flags
  if (options.quiet) {
    logger.setLevel(LogLevel.ERROR); // Only show errors
    logger.setInternalLevel(LogLevel.SILENT); // Suppress internal logs
  } else if (options.debug) {
    logger.setLevel(LogLevel.DEBUG);
    logger.setInternalLevel(LogLevel.DEBUG);
  } else if (options.verbose) {
    logger.setLevel(LogLevel.VERBOSE);
    logger.setInternalLevel(LogLevel.INFO);
  } else {
    logger.setLevel(LogLevel.INFO); // Default level
    logger.setInternalLevel(LogLevel.WARN);
  }

  // Configure output formatter
  formatter.configure({
    quiet: options.quiet,
    maxWidth: process.stdout.columns || 80
  });

  // Setup debug logging for development
  if (options.trace) {
    debugLogger.setLevel(DebugLogLevel.TRACE);
    debugLogger.setTrace(true);
  } else if (options.debug) {
    debugLogger.setLevel(DebugLogLevel.DEBUG);
  } else if (options.verbose) {
    debugLogger.setLevel(DebugLogLevel.INFO);
  }


  // Internal debug logging only in debug mode
  if (options.debug) {
    debugLogger.debug('Logging configured', {
      level: options.quiet ? 'QUIET' : options.debug ? 'DEBUG' : options.verbose ? 'VERBOSE' : 'INFO'
    });
  }
}

program
  .name('apix')
  .description('Add working Hedera integrations to your Next.js app')
  .version(packageJson.version)
  .option('-q, --quiet', 'Minimal output (errors only)')
  .option('-v, --verbose', 'Detailed output')
  .option('--debug', 'Debug output with internal details')
  .option('--trace', 'Trace logging with stack traces')
  .hook('preAction', (thisCommand, actionCommand) => {
    // Setup logging and formatting based on global options
    const options = program.opts();
    setupLogging(options);

    // Show minimal header unless in quiet mode (or when stdout must stay pure JSON)
    const pureJsonCommand = ['hook', 'schema', 'brief', 'mcp'].includes(actionCommand.name());
    if (!options.quiet && !actionCommand.opts().json && !pureJsonCommand) {
      console.log(chalk.bold('APIX'), chalk.gray(`v${packageJson.version}`));
      if (options.verbose) {
        console.log(chalk.gray('Hedera integrations for Next.js apps\n'));
      }
    }
  });

program
  .command('analyze')
  .description('Analyze your project and suggest Hedera integrations')
  .option('-d, --directory <path>', 'Project directory to analyze', '.')
  .option('-v, --verbose', 'Show detailed analysis')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    debugLogger.startCommand('analyze', [options.directory || '.']);
    debugLogger.debug('Starting project analysis', { options: allOptions });

    try {
      await ensureCliInitialized(allOptions);
      const result = await cli.analyze(allOptions);
      debugLogger.endCommand(true, result);
      debugLogger.success('Project analysis completed successfully');
      process.exit(0);
    } catch (error: any) {
      debugLogger.endCommand(false);
      debugLogger.error('Analysis failed', error, {
        command: 'analyze',
        options: allOptions,
        stack: error?.stack
      });
      formatter.error('Analysis failed. Use --debug for detailed error information.');
      process.exit(1);
    }
  });

program
  .command('add <integration>')
  .description(`Add a Hedera integration to your project: ${describeIntegrations()}`)
  .addHelpText('after', `\nIntegrations: ${describeIntegrations()}\nNext.js App Router + TypeScript only in this version.`)
  .option('-n, --name <n>', 'Integration name')
  .option('-s, --symbol <symbol>', 'Token symbol (for HTS)')
  .option('-f, --force', 'Force overwrite existing files')
  .option('--create-token', 'HTS only: also create the token on Hedera (needs HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY)')
  .option('-y, --yes', 'Skip the confirmation before spending HBAR on mainnet')
  .action(async (rawIntegration, options) => {
    // The one place aliases (hcs, contract) become canonical names
    const integration = normalizeIntegration(rawIntegration);
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    debugLogger.startCommand('add', [integration, JSON.stringify(options)]);
    debugLogger.debug('Starting integration addition', {
      integration,
      options: allOptions
    });

    try {
      await ensureCliInitialized();
      const result = await cli.addIntegration(integration, options);
      debugLogger.endCommand(true, result);
      debugLogger.success(`Integration '${integration}' added successfully`);
      process.exit(0);
    } catch (error: any) {
      debugLogger.endCommand(false);
      debugLogger.error('Integration failed', error, {
        command: 'add',
        integration,
        options: allOptions,
        stack: error?.stack
      });
      console.error(chalk.red(`❌ Integration '${integration}' failed: ${maskSecrets(String(error?.message ?? error))}`));
      console.error(chalk.gray('   Use --debug for detailed error information.'));
      process.exit(1);
    }
  });

program
  .command('init')
  .description('Initialize APIx configuration in your project')
  .option('-f, --force', 'Force reinitialize')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    try {
      await ensureCliInitialized(allOptions);
      await cli.init(options);
      process.exit(0);
    } catch (error) {
      logger.error('Initialization failed:', error);
      process.exit(1);
    }
  });

program
  .command('status')
  .description('Check status of Hedera integrations')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    try {
      await ensureCliInitialized(allOptions);
      await cli.status();
      process.exit(0);
    } catch (error) {
      logger.error('Status check failed:', error);
      process.exit(1);
    }
  });

program
  .command('health')
  .description('Run health checks on your project and integrations')
  .option('-q, --quick', 'Run quick health check')
  .option('--fix', 'Show auto-fix suggestions')
  .option('--strict', 'Exit 1 unless every area is ok')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    debugLogger.startCommand('health', [options.quick ? '--quick' : '']);
    debugLogger.debug('Starting health check', { options: allOptions });

    try {
      await ensureCliInitialized(allOptions);
      const areas = await cli.health(options);
      debugLogger.endCommand(true, areas);
      debugLogger.success('Health check completed successfully');
      process.exit(HealthChecker.exitCode(areas, !!options.strict));
    } catch (error: any) {
      debugLogger.endCommand(false);
      debugLogger.error('Health check failed', error, {
        command: 'health',
        options: allOptions,
        stack: error?.stack
      });
      console.error(chalk.red('❌ Health check failed. Use --debug for detailed error information.'));
      process.exit(1);
    }
  });

// =============================================================================
// AI COMMANDS
// =============================================================================

program
  .command('generate <integration>')
  .description('Classify your requirement with AI, then write the same files as apix add')
  .option('--industry <industry>', 'Target industry (pharmaceutical, financial-services, insurance, etc.)')
  .option('-f, --force', 'Force overwrite existing files')
  .action(async (integration, options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    debugLogger.startCommand('generate', [integration, JSON.stringify(options)]);
    debugLogger.debug('Starting AI-assisted generation', {
      integration,
      options: allOptions
    });

    try {
      await ensureCliInitialized();
      const result = await cli.generateEnterpriseIntegration(integration, options);
      debugLogger.endCommand(true, result);
      debugLogger.success(`Integration '${integration}' generated successfully`);
      process.exit(0);
    } catch (error: any) {
      debugLogger.endCommand(false);
      debugLogger.error('Generation failed', error, {
        command: 'generate',
        integration,
        options: allOptions,
        stack: error?.stack
      });
      reportFailure(error);
    }
  });

program
  // Experimental: listed in --help only when APIX_EXPERIMENTAL=1
  .command('compose', { hidden: !experimentalEnabled() })
  .description('(experimental) AI-powered custom code composition for novel requirements')
  .option('--experimental', 'Acknowledge that compose is experimental')
  .option('--requirements <requirements>', 'Natural language requirement description')
  .option('--industry <industry>', 'Target industry context')
  .option('--constraints <constraints...>', 'Technical or business constraints')
  .action(async (options) => {
    if (!options.experimental && !experimentalEnabled()) {
      reportFailure(new Error('compose is experimental; re-run with --experimental'));
    }
    try {
      await ensureCliInitialized();
      await cli.composeCustomCode(options);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // compose
    }
  });

program
  .command('chat')
  .description('Chat with the AI assistant about Hedera development')
  .option('--context <context>', 'Initial business context')
  .option('--industry <industry>', 'Industry context')
  .option('--session-file <file>', 'Load previous conversation session')
  .option('--clean', 'Start in clean mode without enhanced UI features')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    try {
      await ensureCliInitialized(allOptions);
      await cli.startConversationalInterface(options);
    } catch (error) {
      reportFailure(error); // chat
    }
  });

program
  .command('validate')
  .description('Check your Hedera configuration locally (network from HEDERA_NETWORK; no network call)')
  .action(async (options) => {
    try {
      await ensureCliInitialized();
    } catch (error) {
      console.error(chalk.red(`❌ ${maskSecrets(error instanceof Error ? error.message : String(error))}`));
      process.exit(1);
    }

    try {
      await cli.comprehensiveValidation(options);
      process.exit(0);
    } catch {
      // comprehensiveValidation has already printed the error
      process.exit(1);
    }
  });

program
  .command('recommend')
  .description('Ask the AI which Hedera services fit your use case')
  .option('--industry <industry>', 'Industry context')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    try {
      await ensureCliInitialized(allOptions);
      await cli.generateRecommendations(allOptions);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // recommend
    }
  });

program
  .command('explain')
  .description('Ask the AI to explain a Hedera concept')
  .argument('<concept>', 'Concept to explain (e.g., "HTS vs smart contracts for loyalty points")')
  .option('--industry <industry>', 'Industry-specific explanation')
  .action(async (concept, options) => {
    try {
      await ensureCliInitialized();
      await cli.explainConcept(concept, options);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // explain
    }
  });

program
  .command('compare')
  .description('Ask the AI to compare Hedera approaches for a use case')
  .argument('<approaches>', 'Approaches to compare (e.g., "HCS vs smart contracts for audit trails")')
  .option('--industry <industry>', 'Industry context')
  .action(async (approaches, options) => {
    try {
      await ensureCliInitialized();
      await cli.compareApproaches(approaches, options);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // compare
    }
  });

program
  .command('confidence')
  .description('Assess AI confidence levels for specific requirements')
  .argument('<requirement>', 'Requirement to assess')
  .option('--detailed', 'Show detailed confidence breakdown')
  .action(async (requirement, options) => {
    try {
      await ensureCliInitialized();
      await cli.assessConfidence(requirement, options);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // confidence
    }
  });

program
  .command('debug')
  .description('AI-powered debugging assistance for Hedera integration issues')
  .argument('<issue>', 'Issue description or error message')
  .option('--context <context>', 'Additional context about the issue')
  .action(async (issue, options) => {
    try {
      await ensureCliInitialized();
      await cli.debugIssue(issue, options);
      process.exit(0);
    } catch (error) {
      reportFailure(error); // debug
    }
  });

program
  .command('create-token')
  .description('Create a fungible token on Hedera (network from HEDERA_NETWORK; live operation)')
  .option('-n, --name <name>', 'Token name', 'Test Token')
  .option('-s, --symbol <symbol>', 'Token symbol', 'TEST')
  .option('-d, --decimals <decimals>', 'Token decimals', '8')
  .option('--supply <supply>', 'Initial supply in the smallest unit (100000 with --decimals 2 = 1,000.00 tokens)', '1000000')
  .option('--max-supply <maxSupply>', 'Cap the supply (smallest units); without it the supply is infinite')
  .option('--admin-key', 'Set the admin key to your operator key', false)
  .option('--supply-key', 'Set the supply key to your operator key (needed to mint)', false)
  .option('--freeze-key', 'Set the freeze key to your operator key', false)
  .option('--wipe-key', 'Set the wipe key to your operator key', false)
  .option('-y, --yes', 'Skip the confirmation before spending HBAR on mainnet')
  .action(async (options) => {
    const globalOptions = program.opts();
    const allOptions = { ...options, ...globalOptions };

    debugLogger.startCommand('create-token', [options.name, options.symbol]);
    debugLogger.debug('Starting token creation', { options: allOptions });

    try {
      await ensureCliInitialized();

      // Convert string options to numbers where needed
      const tokenOptions = {
        name: options.name,
        symbol: options.symbol,
        decimals: Number(options.decimals),
        initialSupply: Number(options.supply),
        ...(options.maxSupply !== undefined ? { maxSupply: Number(options.maxSupply) } : {}),
        adminKey: options.adminKey,
        supplyKey: options.supplyKey,
        freezeKey: options.freezeKey,
        wipeKey: options.wipeKey
      };

      const result = await cli.createTokenOnBlockchain(tokenOptions, { yes: options.yes });
      debugLogger.endCommand(true, result);
      debugLogger.success(`Token '${options.name}' created successfully`);
      process.exit(0);
    } catch (error: any) {
      debugLogger.endCommand(false);
      debugLogger.error('Token creation failed', error, {
        command: 'create-token',
        options: allOptions,
        stack: error?.stack
      });
      console.error(chalk.red(`❌ ${maskSecrets(error instanceof Error ? error.message : String(error))}`));
      process.exit(1);
    }
  });

// =============================================================================
// DEBUG DASHBOARD COMMANDS
// =============================================================================

program
  .command('logs')
  .description('View recent APIX command logs')
  .option('-n, --count <count>', 'Number of log entries to show', '50')
  .option('-l, --level <level>', 'Filter by log level (error, warn, info, debug, trace)')
  .option('-c, --command <command>', 'Filter by command name')
  .action(async (options) => {
    try {
      const count = parseInt(options.count);
      const logs = await debugLogger.getRecentLogs(count);

      const filteredLogs = logs.filter(log => {
        if (options.level && log.level !== DebugLogLevel[options.level.toUpperCase() as keyof typeof DebugLogLevel]) {
          return false;
        }
        if (options.command && log.command !== options.command) {
          return false;
        }
        return true;
      });

      console.log(chalk.cyan.bold(`📊 Recent APIX Logs (${filteredLogs.length} entries)`));
      console.log(chalk.gray(`Log directory: ${debugLogger.getLogDirectory()}\n`));

      if (filteredLogs.length === 0) {
        console.log(chalk.yellow('No logs found matching the criteria.'));
        return;
      }

      for (const log of filteredLogs) {
        const timestamp = new Date(log.timestamp).toLocaleString();
        const levelColors: Record<number, any> = {
          [DebugLogLevel.ERROR]: chalk.red,
          [DebugLogLevel.WARN]: chalk.yellow,
          [DebugLogLevel.INFO]: chalk.blue,
          [DebugLogLevel.DEBUG]: chalk.gray,
          [DebugLogLevel.TRACE]: chalk.magenta
        };

        const levelColor = levelColors[log.level] || chalk.white;
        const levelName = DebugLogLevel[log.level];

        console.log(`${chalk.dim(timestamp)} ${levelColor(levelName.padEnd(5))} ${log.message}`);

        if (log.command) {
          console.log(`  ${chalk.cyan('Command:')} ${log.command}`);
        }

        if (log.context) {
          console.log(`  ${chalk.gray(JSON.stringify(log.context, null, 2))}`);
        }

        if (log.error) {
          console.log(`  ${chalk.red('Error:')} ${log.error.message}`);
          if (log.error.stack && options.trace) {
            console.log(`  ${chalk.red('Stack:')} ${log.error.stack}`);
          }
        }

        console.log('');
      }
      process.exit(0);
    } catch (error: any) {
      console.error(chalk.red('❌ Failed to retrieve logs:'), maskSecrets(String(error?.message)));
      process.exit(1);
    }
  });

program
  .command('last-error')
  .description('Show details of the last error that occurred')
  .action(async () => {
    try {
      const lastError = await debugLogger.getLastError();

      if (!lastError) {
        console.log(chalk.green('✅ No recent errors found!'));
        return;
      }

      console.log(chalk.red.bold('❌ Last Error Details'));
      console.log(chalk.gray(`Occurred: ${new Date(lastError.timestamp).toLocaleString()}\n`));

      console.log(chalk.cyan('Message:'), lastError.message);

      if (lastError.command) {
        console.log(chalk.cyan('Command:'), lastError.command);
      }

      if (lastError.context) {
        console.log(chalk.cyan('Context:'));
        console.log(JSON.stringify(lastError.context, null, 2));
      }

      if (lastError.error) {
        console.log(chalk.cyan('Error Details:'));
        console.log(`  Message: ${lastError.error.message}`);
        if (lastError.error.code) {
          console.log(`  Code: ${lastError.error.code}`);
        }
        if (lastError.error.stack) {
          console.log(`  Stack: ${lastError.error.stack}`);
        }
      }

      console.log(chalk.yellow('\n💡 Tip: Use --debug flag with commands for detailed logging.'));
      process.exit(0);
    } catch (error: any) {
      console.error(chalk.red('❌ Failed to retrieve last error:'), maskSecrets(String(error?.message)));
      process.exit(1);
    }
  });

program
  .command('debug-info')
  .description('Show debug configuration and log file information')
  .action(async () => {
    try {
      console.log(chalk.cyan.bold('🔍 APIX Debug Configuration'));
      console.log('');

      console.log(chalk.cyan('Log Directory:'), debugLogger.getLogDirectory());
      console.log(chalk.cyan('Current Log File:'), debugLogger.getCurrentLogFile() || 'None');

      // Check log directory size
      const fs = require('fs-extra');
      const path = require('path');
      const logDir = debugLogger.getLogDirectory();

      if (await fs.pathExists(logDir)) {
        const files = await fs.readdir(logDir);
        const logFiles = files.filter((f: string) => f.endsWith('.log'));
        console.log(chalk.cyan('Total Log Files:'), logFiles.length);

        if (logFiles.length > 0) {
          let totalSize = 0;
          for (const file of logFiles) {
            const stats = await fs.stat(path.join(logDir, file));
            totalSize += stats.size;
          }
          console.log(chalk.cyan('Total Log Size:'), `${(totalSize / 1024 / 1024).toFixed(2)} MB`);
        }
      } else {
        console.log(chalk.yellow('Log directory does not exist yet.'));
      }

      console.log('');
      console.log(chalk.cyan.bold('Available Debug Commands:'));
      console.log('  apix logs                 - View recent logs');
      console.log('  apix last-error          - Show last error details');
      console.log('  apix debug-info          - Show this information');
      console.log('');
      console.log(chalk.cyan.bold('Debug Flags:'));
      console.log('  --debug                  - Enable debug logging');
      console.log('  --verbose               - Enable verbose output');
      console.log('  --trace                 - Enable trace logging with stack traces');
      process.exit(0);
    } catch (error: any) {
      console.error(chalk.red('❌ Failed to retrieve debug information:'), maskSecrets(String(error?.message)));
      process.exit(1);
    }
  });

program
  .command('scan')
  .description('Check a repo for leaked keys and common Hedera mistakes (no keys or network needed)')
  .option('-d, --directory <path>', 'Project directory to scan', '.')
  .option('--json', 'Print the result as JSON (for agents and CI)')
  .option('--no-history', 'Skip searching git history for committed keys')
  .option('--strict', 'Also exit 1 on warnings, not only on blockers')
  .option('--sarif <file>', 'Also write the findings as SARIF 2.1.0 (for GitHub code scanning)')
  .addHelpText('after', '\nExit codes: 0 = nothing blocking, 1 = blockers found (or warnings with --strict), 2 = the scan could not run.\nAccept a reviewed finding with apix accept <id> --reason "..." (it expires when the code changes); apix-ignore comments only silence warnings and info.')
  .action(async (options) => {
    try {
      const { runScan } = await import('../scan');
      const result = runScan(options.directory, { history: options.history });
      if (options.sarif) {
        const { toSarif } = await import('../scan/sarif');
        require('fs').writeFileSync(options.sarif, JSON.stringify(toSarif(result, packageJson.version), null, 2) + '\n');
      }
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const { formatScan } = await import('../scan/report');
        console.log(formatScan(result));
      }
      const failed = result.summary.blocker > 0 || (options.strict && result.summary.warning > 0);
      process.exit(failed ? 1 : 0);
    } catch (error: any) {
      const message = maskSecrets(String(error?.message ?? error));
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 2, command: 'scan', error: message }) + '\n');
      } else {
        console.error(chalk.red(`❌ Scan failed: ${message}`));
      }
      process.exit(2);
    }
  });

program
  .command('accept <finding-id>')
  .description('Accept a reviewed finding in apix.allowlist.json, pinned to the code or value it points at (no keys needed)')
  .option('--reason <text>', 'Why this is acceptable (required; reviewers read it in the pull request)')
  .option('--by <who>', 'Who accepts it (default: git user.name <user.email>)')
  .option('-d, --directory <path>', 'Project directory', '.')
  .option('--network <network>', 'Also look in apix check findings for this network (testnet or mainnet; read-only)')
  .option('--no-history', 'Skip searching git history for committed keys')
  .option('--json', 'Print the result as JSON (for agents and CI)')
  .addHelpText('after', '\nThe acceptance holds while the flagged code (or the map and chain values) stays the same. When it changes, the finding comes back with "previously accepted on <date> by <who>". Commit apix.allowlist.json in a reviewed pull request.\nRead failures cannot be accepted. Exit codes: 0 = accepted, 1 = refused or unknown id, 2 = could not run.')
  .action(async (findingId: string, options) => {
    try {
      const network = options.network;
      if (network !== undefined && network !== 'testnet' && network !== 'mainnet') {
        throw Object.assign(new Error(`--network must be "testnet" or "mainnet", not "${network}".`), { kind: 'invalid' });
      }
      const { runAccept } = await import('../scan/accept');
      const result = await runAccept(options.directory, findingId, { reason: options.reason ?? '', by: options.by, network, history: options.history });
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const e = result.entry;
        console.log(chalk.green(`✔ Accepted ${e.id} (${e.rule}${e.file ? `, ${e.file}${e.line ? `:${e.line}` : ''}` : ''})`));
        console.log(`  Reason: ${e.reason}`);
        console.log(`  By: ${e.acceptedBy} · ${e.acceptedAt}`);
        console.log(chalk.gray(`  Pinned to ${result.covers} (fingerprint ${e.fingerprint}): it expires when that changes.`));
        if (result.replaced.length) console.log(chalk.gray(`  Replaced: ${result.replaced.join(', ')}`));
        console.log(chalk.gray(`  Written to ${result.file}: commit it in a pull request so the acceptance is reviewed.`));
      }
      process.exit(0);
    } catch (caught: unknown) {
      const error = caught as { message?: string; kind?: string } | undefined;
      const message = maskSecrets(String(error?.message ?? caught));
      const kind: string = error?.kind ?? 'error';
      const code = kind === 'unknown-id' || kind === 'refused' || kind === 'invalid' ? 1 : 2;
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'accept', error: message, kind }) + '\n');
      } else {
        console.error(chalk.red(`❌ ${code === 1 ? 'Not accepted' : 'Accept failed'}: ${message}`));
      }
      process.exit(code);
    }
  });

program
  .command('rules')
  .description('Write the APIX web3 production rules into your coding agent\'s rules files (AGENTS.md, CLAUDE.md, GEMINI.md, Cursor) and install its Claude Code hooks')
  .option('-d, --directory <path>', 'Project directory', '.')
  .option('--dry-run', 'Show what would change without writing')
  .option('--print', 'Print the rules to stdout instead of writing files')
  .option('--hooks', 'Install the Claude Code hooks even if the project has no .claude/ folder yet')
  .option('--skip-hooks', 'Do not install the Claude Code hooks')
  .option('--remove-hooks', 'Remove APIX\'s Claude Code hooks (leaves your own hooks alone)')
  .addHelpText('after', '\nHooks (Claude Code): before an edit, refuse one that writes a private key or another prefixed secret (AWS, Stripe live, GitHub, Slack, Anthropic, OpenAI, Google API keys, PEM keys, database URLs with a password) into code, or a secret into a public variable; after an edit, tell the agent what apix scan found in that file. They run the APIX installed in the project and never block the session if APIX is missing.')
  .action(async (options) => {
    try {
      const path = require('path');
      const fs = require('fs');
      const root = path.resolve(options.directory);
      const { writeRules, hederaDocsTip } = await import('../agent-rules/rules-file');
      const { installClaudeHooks, removeClaudeHooks, SETTINGS_PATH } = await import('../agent-rules/hooks');
      const { CHECKLIST } = await import('../agent-rules/checklist');
      if (options.print) {
        process.stdout.write(CHECKLIST);
        process.exit(0);
      }
      const dry = options.dryRun ? chalk.gray(' (dry run)') : '';
      const show = (action: string, file: string) => {
        const verb = action === 'unchanged' || action === 'absent' ? chalk.gray(action) : chalk.green(action);
        console.log(`  ${verb}  ${file}${dry}`);
      };
      if (options.removeHooks) {
        show(removeClaudeHooks(root, options.dryRun), `${SETTINGS_PATH} (APIX hooks)`);
        process.exit(0);
      }
      for (const change of writeRules(root, undefined, options.dryRun)) show(change.action, change.file);
      const wantsHooks = !options.skipHooks && (options.hooks || fs.existsSync(path.join(root, '.claude')));
      if (wantsHooks) show(installClaudeHooks(root, options.dryRun), `${SETTINGS_PATH} (hooks)`);
      console.log(chalk.gray('\nYour own content in these files is untouched; APIX only manages its marked section and its own hooks.'));
      if (!wantsHooks && !options.skipHooks) console.log(chalk.gray('No .claude/ folder: Claude Code hooks not installed (add --hooks to install them).'));
      const tip = hederaDocsTip(root);
      if (tip) console.log(chalk.gray(`\n${tip}`));
      process.exit(0);
    } catch (error: any) {
      console.error(chalk.red(`❌ Writing rules failed: ${maskSecrets(String(error?.message ?? error))}`));
      process.exit(1);
    }
  });

program
  .command('map')
  .description('Work with the production map (apix.yaml): the reviewed file that declares who may do what on-chain');

const mapCommand = program.commands.find((command) => command.name() === 'map')!;

mapCommand
  .command('validate')
  .description('Check apix.yaml is coherent and review it for authority risks (no keys or network needed)')
  .option('-d, --directory <path>', 'Directory holding apix.yaml', '.')
  .option('--json', 'Print the result as JSON (for agents and CI)')
  .addHelpText('after', '\nExit codes: 0 = valid, no blockers; 1 = valid but has blockers; 2 = the map is missing or invalid.')
  .action(async (options) => {
    try {
      const { validateMap, mapExitCode } = await import('../map');
      const result = validateMap(options.directory);
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const { formatMapValidate } = await import('../map/report');
        console.log(formatMapValidate(result));
      }
      process.exit(mapExitCode(result));
    } catch (error: any) {
      const message = maskSecrets(String(error?.message ?? error));
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'map-validate', error: message }) + '\n');
      } else {
        console.error(chalk.red(`❌ map validate failed: ${message}`));
      }
      process.exit(2);
    }
  });

mapCommand
  .command('draft')
  .description('Write a first apix.draft.yaml from the repository and the chain, for the team to review (public mirror reads, no keys)')
  .option('-d, --directory <path>', 'Project directory', '.')
  .option('--network <network>', 'Network to read (testnet or mainnet); repeat for both. Default: every network found', (value: string, previous: string[] = []) => [...previous, value])
  .option('--out <file>', 'Output file, relative to the directory', 'apix.draft.yaml')
  .option('--json', 'Print the draft and the report as JSON')
  .option('--force', 'Overwrite an existing draft')
  .addHelpText('after', '\nNever touches apix.yaml. Every value it could not establish is left out with a "# review" comment.\nExit codes: 0 = draft written; 2 = could not run (nothing found, a read failed, or the draft already exists).')
  .action(async (options) => {
    try {
      const networks: string[] | undefined = options.network;
      for (const n of networks ?? []) {
        if (n !== 'testnet' && n !== 'mainnet') throw new Error(`--network must be testnet or mainnet, not "${n}"`);
      }
      const { draftMap, formatDraftReport } = await import('../map/draft');
      const { HederaAdapter } = await import('../adapters/hedera');
      const { HederaDiscovery } = await import('../adapters/hedera/discover');
      const { report, yaml } = await draftMap(options.directory, {
        networks: networks as Array<'testnet' | 'mainnet'> | undefined,
        out: options.out,
        force: Boolean(options.force),
        readersFor: (network) => {
          const adapter = new HederaAdapter({ network });
          return { adapter, discovery: new HederaDiscovery(adapter.client) };
        },
      });
      if (options.json) {
        process.stdout.write(JSON.stringify({ ...report, draft: yaml }, null, 2) + '\n');
      } else {
        const path = require('path');
        console.log(formatDraftReport(report, path.resolve(options.directory)));
      }
      process.exit(0);
    } catch (error: any) {
      const message = maskSecrets(String(error?.message ?? error));
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'map draft', error: message }) + '\n');
      } else {
        console.error(chalk.red(`❌ map draft failed: ${message}`));
      }
      process.exit(2);
    }
  });

mapCommand
  .command('schema')
  .description('Print the production map JSON Schema (also committed as apix.schema.json for editor autocomplete)')
  .action(async () => {
    const { jsonSchema } = await import('../map');
    process.stdout.write(JSON.stringify(jsonSchema(), null, 2) + '\n');
    process.exit(0);
  });

program
  .command('brief')
  .description('Print the session-start brief: the token and key decisions recorded in apix.yaml (no keys needed)')
  .option('--json', 'Print as JSON: { "brief": "..." }')
  .action(async (options) => {
    const { buildBrief } = await import('../agent-rules/brief');
    const brief = buildBrief(process.cwd()) ?? '';
    if (options.json) process.stdout.write(JSON.stringify({ brief }) + '\n');
    else if (brief) process.stdout.write(brief + '\n');
    process.exit(0);
  });

program
  .command('verify [dir]')
  .description('Run scan, map validate and check, and give one verdict (read-only; no keys needed)')
  .option('--network <network>', "Network to check against: testnet or mainnet (default: the map's first)")
  .option('--strict', 'Also exit 1 on warnings, not only on blockers')
  .option('--json', 'Print the result as JSON (for agents and CI)')
  .option('--write [file]', 'Also write a byte-stable apix/verify.<network>.json (and apix/check.<network>.json)')
  .option('--no-history', 'Skip searching git history for committed keys')
  .option('--no-verification', "Skip asking HashScan's verification service (Sourcify) whether each contract's source is verified")
  .addHelpText('after', '\nExit codes: 0 = no blockers (or warnings without --strict), 1 = blockers (or warnings with --strict), 2 = the map is invalid.\nRuns scan (repo), map validate, then check (public mirror-node GETs, plus one public GET per contract to HashScan\'s verification service; skip that with --no-verification). A failing step never hides the others, and whatever cannot be read is a blocker, never a pass.')
  .action(async (dir, options) => {
    const fs = require('fs');
    const path = require('path');
    try {
      const directory = dir ?? '.';
      const network = options.network;
      if (network && network !== 'testnet' && network !== 'mainnet') {
        throw new Error(`--network must be "testnet" or "mainnet", not "${network}".`);
      }
      const { runVerify, verifyExitCode, verifyJson, verifyArtifact } = await import('../verify');
      const { canonicalJson, toArtifact, checkArtifactPath } = await import('../check');
      const result = await runVerify(directory, { network, history: options.history, verification: options.verification === false ? false : undefined });

      if (options.write) {
        const net = result.network ?? 'testnet';
        const verifyFile = typeof options.write === 'string' ? options.write : path.join(directory, 'apix', `verify.${net}.json`);
        fs.mkdirSync(path.dirname(verifyFile), { recursive: true });
        fs.writeFileSync(verifyFile, canonicalJson(verifyArtifact(result)));
        // Keep writing apix/check.<network>.json too, so the session brief keeps reading it
        if (result.check.ran && !('error' in result.check) && result.check.outcome.kind === 'checked') {
          const checkFile = checkArtifactPath(directory, result.check.outcome.result.network);
          fs.mkdirSync(path.dirname(checkFile), { recursive: true });
          fs.writeFileSync(checkFile, canonicalJson(toArtifact(result.check.outcome.result)));
        }
        if (!options.json) console.log(chalk.gray(`Wrote ${verifyFile}`));
      }

      if (options.json) {
        process.stdout.write(JSON.stringify(verifyJson(result), null, 2) + '\n');
      } else {
        const { formatVerify } = await import('../verify/report');
        console.log(formatVerify(result));
      }
      process.exit(verifyExitCode(result, options.strict));
    } catch (error) {
      console.error(chalk.red(`❌ ${maskSecrets(error instanceof Error ? error.message : String(error))}`));
      process.exit(2);
    }
  });

program
  .command('check')
  .description('Compare the production map (apix.yaml) with the chain and report where they disagree (read-only)')
  .option('-d, --directory <path>', 'Directory holding apix.yaml', '.')
  .requiredOption('--network <network>', 'Network to check against: testnet or mainnet')
  .option('--json', 'Print the result as JSON (for agents and CI)')
  .option('--strict', 'Also exit 1 on warnings, not only on blockers')
  .option('--sarif <file>', 'Also write the findings as SARIF 2.1.0 (for GitHub code scanning)')
  .option('--write [file]', 'Also write a byte-stable JSON result (default apix.check.<network>.json)')
  .option('--no-verification', "Skip asking HashScan's verification service (Sourcify) whether each contract's source is verified")
  .addHelpText('after', '\nExit codes: 0 = the chain matches the map, 1 = blockers (or warnings with --strict), 2 = the map is invalid/missing or the network is wrong.\nReads are public mirror-node GETs, plus one public GET per contract to HashScan\'s verification service (sourcify.dev; skip with --no-verification): no keys, no transactions. Whatever cannot be read is reported, never counted as a match.')
  .action(async (options) => {
    const fs = require('fs');
    const path = require('path');
    try {
      const network = options.network;
      if (network !== 'testnet' && network !== 'mainnet') {
        throw new Error(`--network must be "testnet" or "mainnet", not "${network}".`);
      }
      const { runCheck, checkExitCode, checkArtifactPath, toArtifact, canonicalJson, checkJson } = await import('../check');
      const outcome = await runCheck(options.directory, network, undefined, options.verification === false ? { verification: false } : {});

      if (outcome.kind === 'checked') {
        if (options.sarif) {
          const { toSarif } = await import('../scan/sarif');
          fs.writeFileSync(options.sarif, JSON.stringify(toSarif(outcome.result, packageJson.version), null, 2) + '\n');
        }
        if (options.write) {
          const file = typeof options.write === 'string' ? options.write : checkArtifactPath(options.directory, network);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, canonicalJson(toArtifact(outcome.result)));
          if (!options.json) console.log(chalk.gray(`Wrote ${file}`));
        }
      }

      if (options.json) {
        process.stdout.write(JSON.stringify(checkJson(outcome), null, 2) + '\n');
      } else {
        const { formatCheck } = await import('../check/report');
        console.log(formatCheck(outcome));
      }
      process.exit(checkExitCode(outcome, options.strict));
    } catch (error: any) {
      const message = maskSecrets(String(error?.message ?? error));
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'check', error: message }) + '\n');
      } else {
        console.error(chalk.red(`❌ check failed: ${message}`));
      }
      process.exit(2);
    }
  });

program
  .command('proof')
  .description('Publish your verification result to HCS (Hedera Consensus Service) and read proofs back');

const proofCommand = program.commands.find((command) => command.name() === 'proof')!;

/** --network for the proof commands: testnet or mainnet, else a clear error */
function proofNetwork(value: string): 'testnet' | 'mainnet' {
  if (value !== 'testnet' && value !== 'mainnet') throw new Error(`--network must be "testnet" or "mainnet", not "${value}".`);
  return value;
}

/** The proof commands' error path: masked, JSON or text, exit 2 */
function proofFailed(command: string, options: { json?: boolean }, error: any): never {
  const message = maskSecrets(String(error?.message ?? error));
  if (options.json) {
    process.stdout.write(JSON.stringify({ schemaVersion: 1, command: `proof-${command}`, error: message }) + '\n');
  } else {
    console.error(chalk.red(`❌ proof ${command} failed: ${message}`));
  }
  process.exit(2);
}

proofCommand
  .command('init')
  .description('Create your project\'s proof topic (submit key = your operator key, no admin key), save its id in apix.yaml and register it in the APIX registry. Needs Hedera credentials; costs HBAR')
  .option('-d, --directory <path>', 'Directory holding apix.yaml', '.')
  .requiredOption('--network <network>', 'testnet (mainnet is not available yet: there is no APIX registry there)')
  .option('--yes', 'On mainnet, spend without asking')
  .option('--json', 'Print the result as JSON')
  .addHelpText('after', '\nThe topic has no admin key: nobody (you included) can ever change or delete it. See docs/proof.md.\nExit codes: 0 = topic created (or already in apix.yaml) and registered; 2 = could not run or refused (nothing created, or the error says what was).')
  .action(async (options) => {
    try {
      const network = proofNetwork(options.network);
      const { initProject } = await import('../attest/publish');
      const { registryFor } = await import('../attest/registry');
      const out = await initProject(options.directory, { network, registryId: registryFor(network), yes: Boolean(options.yes) });
      if (options.json) {
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'proof-init', network, ...out }, null, 2) + '\n');
      } else {
        const { formatInit } = await import('../attest/report');
        console.log(formatInit(out, network));
      }
      process.exit(0);
    } catch (error: any) {
      proofFailed('init', options, error);
    }
  });

proofCommand
  .command('publish')
  .description('Run the same checks as `apix verify`, publish the result (pass or fail) to your proof topic and print the HashScan link. Needs Hedera credentials; costs HBAR')
  .option('-d, --directory <path>', 'Directory holding apix.yaml', '.')
  .requiredOption('--network <network>', 'Network to check and publish on: testnet or mainnet')
  .option('--repo', 'Also record origin\'s public URL (credentials removed)')
  .option('--allow-dirty', 'Publish from uncommitted changes, as "self-reported"')
  .option('--yes', 'On mainnet, spend without asking')
  .option('--json', 'Print the result as JSON')
  .addHelpText('after', '\nThe proof holds counts and hashes only: never paths, messages or code. See docs/proof.md.\nExit codes: 0 = published, result pass; 1 = published, result fail; 2 = could not run (nothing was published).')
  .action(async (options) => {
    try {
      const network = proofNetwork(options.network);
      const { publishProof } = await import('../attest/publish');
      const out = await publishProof(options.directory, {
        network, apixVersion: packageJson.version, repo: Boolean(options.repo), allowDirty: Boolean(options.allowDirty), yes: Boolean(options.yes),
      });
      const { badgeFor } = await import('../attest/badge');
      const badge = badgeFor({ proof: out.proof, sequence: out.receipt.sequenceNumber as number, consensusTimestamp: out.receipt.consensusTimestamp, network });
      if (options.json) {
        const badgeJson = badge.qualifies ? { badge: badge.badge } : { badge: null, noBadgeReason: badge.reason };
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'proof-publish', network, proof: out.proof, message: out.text, receipt: out.receipt, ...badgeJson }, null, 2) + '\n');
      } else {
        const { formatPublish } = await import('../attest/report');
        console.log(formatPublish(out, network, badge));
      }
      process.exit(out.proof.result === 'pass' ? 0 : 1);
    } catch (error: any) {
      proofFailed('publish', options, error);
    }
  });

proofCommand
  .command('list')
  .description('List a project\'s proofs, or the projects in the APIX registry (public mirror reads, no keys)')
  .option('-d, --directory <path>', 'Directory holding apix.yaml', '.')
  .requiredOption('--network <network>', 'testnet or mainnet')
  .option('--topic <id>', 'A proof topic to list (default: the one in apix.yaml; with neither, the registry\'s projects)')
  .option('--json', 'Print the result as JSON')
  .addHelpText('after', '\nInvalid messages are listed as invalid, never dropped. Registry entries are self-claimed; each is checked against its topic.\nExit codes: 0 = listed; 2 = could not read.')
  .action(async (options) => {
    try {
      const network = proofNetwork(options.network);
      const { MirrorClient } = await import('../adapters/hedera/mirror');
      const { listProofs, listRegistry } = await import('../attest/read');
      const { registryFor } = await import('../attest/registry');
      const report = await import('../attest/report');
      const mirror = new MirrorClient({ network });

      let topic: string | undefined = options.topic;
      if (topic !== undefined && !/^\d+\.\d+\.\d+$/.test(topic)) throw new Error(`--topic must be a topic id like 0.0.1234, not "${topic}".`);
      if (!topic) {
        const { loadMap } = await import('../map/parse');
        const loaded = loadMap(options.directory);
        if (loaded.found && (!loaded.map || loaded.errors.length)) {
          throw new Error(`${loaded.rel} is not valid: fix it (\`apix map validate\`), or pass --topic.`);
        }
        topic = loaded.map?.proof?.topic?.[network];
      }

      if (topic) {
        const list = await listProofs(mirror, topic);
        if (options.json) process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'proof-list', network, ...list }, null, 2) + '\n');
        else console.log(report.formatProofList(list, network));
      } else {
        const registryId = registryFor(network);
        if (!registryId) throw new Error(`There is no APIX registry on ${network} yet, and no proof topic was given: pass --topic.`);
        const list = await listRegistry(mirror, registryId);
        if (options.json) process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'proof-list', network, ...list }, null, 2) + '\n');
        else console.log(report.formatRegistryList(list, network));
      }
      process.exit(0);
    } catch (error: any) {
      proofFailed('list', options, error);
    }
  });

proofCommand
  .command('badge')
  .description('Print a README badge for the latest proof on your proof topic, linked to it on HashScan (public mirror reads, no keys)')
  .option('-d, --directory <path>', 'Directory holding apix.yaml (and README.md for --readme)', '.')
  .option('--network <network>', 'testnet or mainnet (default: the only network with a proof topic in apix.yaml)')
  .option('--topic <id>', 'The proof topic to read (default: proof.topic.<network> from apix.yaml; needs --network)')
  .option('--readme', 'Write the badge into README.md between <!-- apix:badge --> and <!-- /apix:badge --> (added under the first heading, replaced on later runs)')
  .option('--json', 'Print the result as JSON')
  .addHelpText('after', '\nOnly a passing, reproducible proof gets a badge: a failing or self-reported latest proof gets none, and the reason is printed. The badge is a static shields.io image. See docs/proof.md.\nExit codes: 0 = badge printed (or written); 1 = the latest proof gets no badge; 2 = could not run (no proof on the topic, or it could not be read).')
  .action(async (options) => {
    try {
      const network = options.network === undefined ? undefined : proofNetwork(options.network);
      const { proofBadge } = await import('../attest/badge');
      const out = await proofBadge(options.directory, { network, topic: options.topic, readme: Boolean(options.readme) });
      if (options.json) {
        const { latest, result } = out;
        const proof = latest.parsed.valid
          ? { sequence: latest.sequence, consensusTimestamp: latest.consensusTimestamp, result: latest.parsed.value.result, trust: latest.parsed.value.trust, commit: latest.parsed.value.commit }
          : { sequence: latest.sequence, consensusTimestamp: latest.consensusTimestamp, invalid: latest.parsed.reason };
        const badgeJson = result.qualifies ? { badge: result.badge } : { badge: null, noBadgeReason: result.reason };
        process.stdout.write(JSON.stringify({ schemaVersion: 1, command: 'proof-badge', network: out.network, topicId: out.list.topic.topicId, flags: out.list.flags, proof, ...badgeJson, ...(out.readme ? { readme: out.readme } : {}) }, null, 2) + '\n');
      } else {
        const { formatBadge } = await import('../attest/report');
        console.log(formatBadge(out.list, out.latest, out.result, out.network, out.readme));
      }
      process.exit(out.exitCode);
    } catch (error: any) {
      proofFailed('badge', options, error);
    }
  });

program
  .command('mcp')
  .description('Start a local MCP server (stdio) so coding agents can call APIX\'s checks as read-only tools')
  .option('--root <path>', 'The only folder the tools may read (default: the current folder)', '.')
  .addHelpText('after', '\nTools: apix_scan, apix_map_validate, apix_map_schema, apix_map, apix_check, apix_verify, apix_brief. All read-only: no file writes, no transactions, no private keys.\nNeeds the MCP SDK next to APIX (npm install --save-dev @modelcontextprotocol/sdk); setup for Claude Code, Codex and Cursor: see docs/mcp.md.')
  .action(async (options) => {
    // stdout carries the MCP protocol: anything else printed there breaks the session
    console.log = console.info = console.warn = console.debug = (...args: unknown[]) => {
      process.stderr.write(args.map(String).join(' ') + '\n');
    };
    try {
      const path = require('path');
      const fs = require('fs');
      const root = path.resolve(options.root);
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw new Error(`--root "${options.root}" is not a folder.`);
      }
      const { startStdioServer } = await import('../mcp/server');
      await startStdioServer({ root, version: packageJson.version });
    } catch (error: any) {
      const { isMcpSdkMissing, mcpSdkMissingMessage } = await import('../mcp/sdk-missing');
      if (isMcpSdkMissing(error)) {
        process.stderr.write(mcpSdkMissingMessage() + '\n');
        process.exit(2);
      }
      process.stderr.write(`APIX MCP server failed to start: ${maskSecrets(String(error?.message ?? error))}\n`);
      process.exit(2);
    }
  });

program
  .command('hook <event>', { hidden: true })
  .description('Run inside a Claude Code hook (pre-tool-use, post-tool-use, stop); reads the hook JSON on stdin')
  .action(async (event) => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const { runHook } = await import('../agent-rules/hook-runner');
    const out = runHook(event, Buffer.concat(chunks).toString('utf8'));
    if (out) process.stdout.write(out + '\n');
    process.exit(0);
  });

program.showHelpAfterError();

try {
  program.parse(process.argv);
  
  if (!process.argv.slice(2).length) {
    program.outputHelp();
  }
} catch (error: any) {
  // Commander throws an error when showing help, this is normal
  if (error.code !== 'commander.helpDisplayed') {
    logger.error('Command failed:', error);
    process.exit(1);
  }
}

export { program };