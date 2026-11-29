/**
 * Fuzz-v1 Unix Domain Socket Server
 *
 * Implements the fuzzer conformance testing protocol:
 *   PeerInfo -> PeerInfo (handshake)
 *   Initialize -> StateRoot (genesis state load)
 *   ImportBlock -> StateRoot | Error (block processing)
 *   GetState -> State (full KV dump)
 *
 * Wire format: 4-byte LE length prefix + JAM-codec message body.
 */

import * as net from 'net';
import * as fs from 'fs';
import {
  decodeMessage,
  encodePeerInfo,
  encodeStateRoot,
  encodeError,
  encodeState,
  frameMessage,
  TAG_PEER_INFO,
  TAG_INITIALIZE,
  TAG_IMPORT_BLOCK,
  TAG_GET_STATE,
  FEATURE_ANCESTRY,
  FEATURE_FORKS,
  FuzzerMessage,
  PeerInfo,
  InitializeMsg,
} from './protocol';
import { Block } from '../types/types';
import { deserializeState } from '../state/serialization/deserialize';
import { State } from '../state/types';
import { serializeState } from '../state/serialization/chapters';
import { toHex } from '../utils';
import { createMemTrieDB } from '../state/trie/mem_store';
import { buildTrieRoot } from '../state/trie/builder';
import { applyBlockStf } from '../stf/applyBlockStf';
import { stateToBlockState, blockStateToState, blockToBlockInput } from './stateConvert';
import { validateHeaderPrior, validateHeaderAuthor, validateHeaderEpochMark } from '../stf/validateHeader';
import { HeaderCodec } from '../codecs/HeaderCodec';
import { hash } from '../utils/crypto';
import { AncestorItem } from '../ancestors/types';
import { initAncestry, extendAncestry } from '../ancestors/ancestry';
import { LOOKUP_ANCHOR_MAX_AGE } from '../consts';

// App identity
const APP_NAME = 'jammy';
const APP_VERSION = { major: 0, minor: 1, patch: 0 };
const JAM_VERSION = { major: 0, minor: 7, patch: 2 };
// Features this target supports
const SUPPORTED_FEATURES = FEATURE_ANCESTRY | FEATURE_FORKS;

interface SessionState {
  // Negotiated features (bitwise AND of both peers)
  features: number;
  // Current chain state 
  state: State | null;
  // Raw KV pairs (31-byte keys) for state root computation and GetState
  kvs: [Uint8Array, Uint8Array][];
  // Last computed state root
  stateRoot: Uint8Array | null;
  // Header hash of the current head, H(E(H))
  headHash: Uint8Array | null;
  // The head's parent, so a sibling of the head can be imported (simple forking)
  parent: ParentSnapshot | null;
  // Last L ancestor headers of the head, the head included (GP 5.3)
  ancestry: AncestorItem[];
}

// Held only as serialized KVs (own copies); the State is rebuilt from them on use
interface ParentSnapshot {
  kvs: [Uint8Array, Uint8Array][];
  stateRoot: Uint8Array;
  headHash: Uint8Array;
  ancestry: AncestorItem[];
}

function copyKvs(kvs: [Uint8Array, Uint8Array][]): [Uint8Array, Uint8Array][] {
  return kvs.map(([k, v]) => [k.slice(), v.slice()] as [Uint8Array, Uint8Array]);
}

/**
 * Handle a single client connection (one fuzzer session).
 */
function handleConnection(socket: net.Socket): void {
  const session: SessionState = {
    features: 0,
    state: null,
    kvs: [],
    stateRoot: null,
    headHash: null,
    parent: null,
    ancestry: [],
  };

  let buffer = new Uint8Array(0);

  socket.on('data', (chunk: Buffer) => {
    const merged = new Uint8Array(buffer.length + chunk.length);
    merged.set(buffer, 0);
    merged.set(chunk, buffer.length);
    buffer = merged;

    // Process complete messages from the buffer
    while (buffer.length >= 4) {
      const msgLen = new DataView(buffer.buffer, buffer.byteOffset).getUint32(0, true);
      if (buffer.length < 4 + msgLen) break; // incomplete message

      const body = buffer.slice(4, 4 + msgLen);
      buffer = buffer.slice(4 + msgLen);

      try {
        const msg = decodeMessage(body);
        handleMessage(session, msg).then((response) => {
          if (response) {
            socket.write(frameMessage(response));
          }
        }).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error('[fuzzer] Message handling error:', message);
          const errResponse = encodeError(`Internal error: ${message}`);
          socket.write(frameMessage(errResponse));
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[fuzzer] Message decode error:', message);
        const errResponse = encodeError(`Decode error: ${message}`);
        socket.write(frameMessage(errResponse));
      }
    }
  });

  socket.on('error', (err) => {
    console.error('[fuzzer] Socket error:', err.message);
  });

  socket.on('close', () => {
    console.log('[fuzzer] Connection closed');
  });
}

/**
 * Process a decoded message and return the response body (without length prefix).
 */
async function handleMessage(session: SessionState, msg: FuzzerMessage): Promise<Uint8Array | null> {
  switch (msg.tag) {
    case TAG_PEER_INFO:
      return handlePeerInfo(session, msg.peer_info);

    case TAG_INITIALIZE:
      return handleInitialize(session, msg.initialize);

    case TAG_IMPORT_BLOCK:
      return handleImportBlock(session, msg.block);

    case TAG_GET_STATE:
      return handleGetState(session, msg.header_hash);

    default:
      console.warn(`[fuzzer] Unexpected message tag`);
      return null;
  }
}

function handlePeerInfo(session: SessionState, remote: PeerInfo): Uint8Array {
  // Session features are the bitwise AND of both peers' features
  session.features = remote.fuzz_features & SUPPORTED_FEATURES;

  console.log(`[fuzzer] Handshake with ${remote.app_name} v${remote.app_version.major}.${remote.app_version.minor}.${remote.app_version.patch}`);
  console.log(`[fuzzer] JAM version: ${remote.jam_version.major}.${remote.jam_version.minor}.${remote.jam_version.patch}`);
  console.log(`[fuzzer] Negotiated features: 0x${session.features.toString(16).padStart(8, '0')}`);

  return encodePeerInfo({
    fuzz_version: remote.fuzz_version,
    fuzz_features: SUPPORTED_FEATURES,
    jam_version: JAM_VERSION,
    app_version: APP_VERSION,
    app_name: APP_NAME,
  });
}

function handleInitialize(
  session: SessionState,
  init: InitializeMsg
): Uint8Array {
  console.log(`[fuzzer] Initialize: ${init.state.length} KVs, ${init.ancestry.length} ancestry items`);

  // Store raw KVs (31-byte keys) for state root and GetState
  session.kvs = init.state;

  // Deserialize into structured State for block processing
  session.state = deserializeState(init.state);

  // Compute state root using 32-byte padded keys (trie uses 32-byte keys)
  const kvs32: [Uint8Array, Uint8Array][] = init.state.map(([k, v]) => {
    const key32 = new Uint8Array(32);
    key32.set(k); // pad 31-byte key to 32 bytes
    return [key32, v] as [Uint8Array, Uint8Array];
  });

  const { root } = computeMerkleRoot32(kvs32);
  session.stateRoot = root;
  session.headHash = hash(HeaderCodec.enc(init.header));
  session.parent = null;
  // The supplied ancestry (empty unless feature-ancestry is negotiated) plus the initial header
  session.ancestry = (session.features & FEATURE_ANCESTRY)
    ? initAncestry(init.ancestry, { slot: init.header.slot, header_hash: session.headHash }, LOOKUP_ANCHOR_MAX_AGE)
    : [];

  console.log(`[fuzzer] State root: ${toHex(root)}`);
  return encodeStateRoot(root);
}

async function handleImportBlock(session: SessionState, block: Block): Promise<Uint8Array> {
  if (!session.state || !session.stateRoot) {
    return encodeError('No state initialized');
  }

  // An invalid block is rejected with an Error and the session state is left
  // unchanged; it is only replaced once the whole import has succeeded.
  const reject = (reason: string): Uint8Array => {
    console.error(`[fuzzer] Block rejected: ${reason}`);
    return encodeError(`Chain error: ${reason}`);
  };

  try {
    console.log(`[fuzzer] ImportBlock: slot=${block.header.slot}`);

    // Simple forking: the block extends either the head or the head's parent
    const parent = session.parent;
    const onParent = parent !== null && toHex(block.header.parent) === toHex(parent.headHash);
    const preState = onParent ? deserializeState(copyKvs(parent.kvs)) : session.state;
    const preRoot = onParent ? parent.stateRoot : session.stateRoot;
    const preHash = onParent ? parent.headHash : session.headHash;
    const preAncestry = onParent ? parent.ancestry : session.ancestry;
    // The lookup-anchor ancestry check (GP 11.35) only runs with feature-ancestry
    const ancestry = (session.features & FEATURE_ANCESTRY) ? preAncestry : undefined;

    // Convert State → BlockState for STF processing
    const blockState = stateToBlockState(preState);
    const blockInput = blockToBlockInput(block);

    const priorInvalid = validateHeaderPrior(block, preHash, blockState, preRoot);
    if (priorInvalid) return reject(priorInvalid);

    // Run all 9 STFs in GP order
    const result = await applyBlockStf(blockState, blockInput, ancestry);

    const authorInvalid = validateHeaderAuthor(block.header, result.postState);
    if (authorInvalid) return reject(authorInvalid);

    const epochMarkInvalid = validateHeaderEpochMark(block.header, result.outputs.safrole);
    if (epochMarkInvalid) return reject(epochMarkInvalid);

    // An error from any sub-STF makes the block invalid
    for (const [stf, out] of Object.entries(result.outputs)) {
      if (out && typeof out === 'object' && 'err' in out) return reject(`${stf} error: ${String(out.err)}`);
    }

    // Convert BlockState back to State
    const state = blockStateToState(result.postState, preState);

    // Re-serialize state to KVs and compute new state root
    const kvs = serializeState(state);

    const kvs32: [Uint8Array, Uint8Array][] = kvs.map(([k, v]) => {
      const key32 = new Uint8Array(32);
      key32.set(k);
      return [key32, v] as [Uint8Array, Uint8Array];
    });

    const { root } = computeMerkleRoot32(kvs32);
    const headHash = hash(HeaderCodec.enc(block.header));

    // A block on the head makes the old head the parent; a sibling keeps the parent
    if (!onParent && (session.features & FEATURE_FORKS) && preHash) {
      session.parent = { kvs: copyKvs(session.kvs), stateRoot: preRoot, headHash: preHash, ancestry: session.ancestry };
    }
    session.state = state;
    session.kvs = kvs;
    session.stateRoot = root;
    session.headHash = headHash;
    // The ancestry follows the chain of the imported block, so a replaced sibling drops out
    session.ancestry = ancestry
      ? extendAncestry(preAncestry, { slot: block.header.slot, header_hash: headHash }, LOOKUP_ANCHOR_MAX_AGE)
      : [];

    console.log(`[fuzzer] Post-block state root: ${toHex(root)}`);
    return encodeStateRoot(root);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[fuzzer] Block import error: ${message}`);
    return encodeError(`Chain error: ${message}`);
  }
}

function handleGetState(session: SessionState, _headerHash: Uint8Array): Uint8Array {
  if (session.kvs.length === 0) {
    return encodeState([]);
  }
  return encodeState(session.kvs);
}

/**
 * Compute Merkle root from 32-byte keyed KV pairs.
 * Wraps computeMerkleRoot but takes pre-padded keys.
 */
function computeMerkleRoot32(kvs: [Uint8Array, Uint8Array][]): { root: Uint8Array } {
  const db = createMemTrieDB();
  const root = buildTrieRoot(db, kvs);
  return { root };
}

// -- Server lifecycle --

export function startServer(socketPath: string): net.Server {
  // Clean up stale socket file
  if (fs.existsSync(socketPath)) {
    fs.unlinkSync(socketPath);
  }

  const server = net.createServer(handleConnection);

  server.listen(socketPath, () => {
    console.log(`[fuzzer] Listening on ${socketPath}`);
  });

  server.on('error', (err) => {
    console.error('[fuzzer] Server error:', err);
    process.exit(1);
  });

  // Clean up on exit
  const cleanup = () => {
    try {
      server.close();
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {}
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  return server;
}
