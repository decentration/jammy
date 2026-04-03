/**
 * Tests for the fuzz-v1 protocol codec.
 * Validates decode/encode against precomputed binary trace files.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
import {
  decodeMessage,
  encodePeerInfo,
  encodeStateRoot,
  frameMessage,
  TAG_PEER_INFO,
  TAG_INITIALIZE,
  TAG_STATE_ROOT,
} from '../../fuzzer/protocol';
import { toHex } from '../../utils';

const EXAMPLES_DIR = path.join(
  __dirname,
  '../../../external/jam-conformance/fuzz-proto/examples/0.7.2/no_forks'
);

describe('Fuzz-v1 protocol codec', () => {
  it('decodes fuzzer PeerInfo from binary', () => {
    const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000000_fuzzer_peer_info.bin')));
    const msg = decodeMessage(bin);

    expect(msg.tag).toBe(TAG_PEER_INFO);
    if (msg.tag !== TAG_PEER_INFO) return;

    expect(msg.peer_info.fuzz_version).toBe(1);
    expect(msg.peer_info.fuzz_features).toBe(2);
    expect(msg.peer_info.jam_version).toEqual({ major: 0, minor: 7, patch: 2 });
    expect(msg.peer_info.app_name).toBe('polkajam-fuzzer');
  });

  it('encodes PeerInfo matching expected target binary', () => {
    const expected = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000000_target_peer_info.bin')));
    const expectedMsg = decodeMessage(expected);

    if (expectedMsg.tag !== TAG_PEER_INFO) throw new Error('Expected PeerInfo');

    // Re-encode
    const encoded = encodePeerInfo(expectedMsg.peer_info);
    expect(Buffer.from(encoded)).toEqual(Buffer.from(expected));
  });

  it('decodes Initialize message from binary', () => {
    const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')));
    const msg = decodeMessage(bin);

    expect(msg.tag).toBe(TAG_INITIALIZE);
    if (msg.tag !== TAG_INITIALIZE) return;

    // Should have 21 KVs (from the fuzzer's genesis state)
    expect(msg.initialize.state.length).toBeGreaterThan(0);

    // Each key should be 31 bytes
    for (const [key, _value] of msg.initialize.state) {
      expect(key.length).toBe(31);
    }

    // Verify header has a slot field
    expect(typeof msg.initialize.header.slot).toBe('number');
  });

  it('decodes StateRoot response from binary', () => {
    const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000001_target_state_root.bin')));
    const msg = decodeMessage(bin);

    expect(msg.tag).toBe(TAG_STATE_ROOT);
    if (msg.tag !== TAG_STATE_ROOT) return;

    expect(msg.state_root.length).toBe(32);
    // Known expected root from previous fuzzer test
    expect(toHex(msg.state_root)).toBe('0x591de2394a0d5f71af530a794c92c37847bddaefb78e33c0c3e76c58fbb139c8');
  });

  it('encodes StateRoot matching expected binary', () => {
    const expected = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000001_target_state_root.bin')));

    // Extract root from expected binary (tag byte + 32 bytes)
    const root = expected.slice(1, 33);
    const encoded = encodeStateRoot(root);

    expect(Buffer.from(encoded)).toEqual(Buffer.from(expected));
  });

  it('decodes first ImportBlock from binary', () => {
    const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000002_fuzzer_import_block.bin')));
    const msg = decodeMessage(bin);

    expect(msg.tag).toBe(0x03); // TAG_IMPORT_BLOCK
    if (msg.tag !== 0x03) return;

    expect(msg.block.header).toBeDefined();
    expect(typeof msg.block.header.slot).toBe('number');
    expect(msg.block.header.slot).toBeGreaterThan(0);
    expect(msg.block.extrinsic).toBeDefined();
  });

  it('Initialize KVs produce correct state root', () => {
    const bin = new Uint8Array(fs.readFileSync(path.join(EXAMPLES_DIR, '00000001_fuzzer_initialize.bin')));
    const msg = decodeMessage(bin);
    if (msg.tag !== TAG_INITIALIZE) throw new Error('Expected Initialize');

    // Pad 31-byte keys to 32 bytes and compute trie root
    const { buildTrieRoot } = require('../../state/trie/builder');
    const { createMemTrieDB } = require('../../state/trie/mem_store');

    const kvs32: [Uint8Array, Uint8Array][] = msg.initialize.state.map(([k, v]: [Uint8Array, Uint8Array]) => {
      const key32 = new Uint8Array(32);
      key32.set(k);
      return [key32, v] as [Uint8Array, Uint8Array];
    });

    const db = createMemTrieDB();
    const root = buildTrieRoot(db, kvs32);

    expect(toHex(root)).toBe('0x591de2394a0d5f71af530a794c92c37847bddaefb78e33c0c3e76c58fbb139c8');
  });
});
