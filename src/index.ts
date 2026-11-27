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

// Under bun, structuredClone resolves a repeated reference that follows a BigInt
// to the wrong object, corrupting cloned state. Detect and replace it.
function cloneKeepsRefs(): boolean {
  const x = {};
  const c = structuredClone([BigInt(1), x, x]);
  return c[1] === c[2];
}

function deepClone(v: any, seen: Map<any, any>): any {
  if (v === null || typeof v !== 'object') return v;
  const hit = seen.get(v);
  if (hit !== undefined) return hit;
  let c: any;
  if (ArrayBuffer.isView(v)) {
    c = v instanceof Uint8Array ? new Uint8Array(v) : (v as any).slice();
    seen.set(v, c);
  } else if (Array.isArray(v)) {
    c = new Array(v.length);
    seen.set(v, c);
    for (let i = 0; i < v.length; i++) c[i] = deepClone(v[i], seen);
  } else if (v instanceof Map) {
    c = new Map();
    seen.set(v, c);
    for (const [k, e] of v) c.set(deepClone(k, seen), deepClone(e, seen));
  } else if (v instanceof Set) {
    c = new Set();
    seen.set(v, c);
    for (const e of v) c.add(deepClone(e, seen));
  } else {
    c = {};
    seen.set(v, c);
    for (const k of Object.keys(v)) c[k] = deepClone(v[k], seen);
  }
  return c;
}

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

  if (!cloneKeepsRefs()) {
    (globalThis as any).structuredClone = (v: unknown) => deepClone(v, new Map());
  }

  console.log(`[jammy] Starting JAM conformance target (GP 0.7.2)`);
  startServer(socketPath);
}

main();
