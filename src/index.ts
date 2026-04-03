/**
 * Jammy — JAM Protocol Implementation
 *
 * CLI entry point for the fuzz-v1 conformance testing target.
 *
 * Usage:
 *   npx ts-node src/index.ts --socket=/tmp/jammy.sock
 *   npx ts-node src/index.ts --socket=/tmp/jam_target.sock
 */

import { startServer } from './fuzzer/server';

const DEFAULT_SOCKET = '/tmp/jam_target.sock';

function main() {
  let socketPath = DEFAULT_SOCKET;

  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--socket=')) {
      socketPath = arg.slice('--socket='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: jammy [--socket=<path>]');
      console.log(`  --socket=<path>  Unix socket path (default: ${DEFAULT_SOCKET})`);
      process.exit(0);
    }
  }

  console.log(`[jammy] Starting JAM conformance target (GP 0.7.2)`);
  startServer(socketPath);
}

main();
