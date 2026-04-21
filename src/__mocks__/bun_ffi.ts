/**
 * Mock for bun:ffi — allows ring-vrf-ffi to import without crashing in Jest/Node.
 * The actual FFI functions will throw if called outside Bun.
 */

export const FFIType = {
  ptr: 0,
  i32: 1,
  u32: 2,
  i64: 3,
  u64: 4,
  f32: 5,
  f64: 6,
  cstring: 7,
};

export const suffix = 'dylib';

export function dlopen(_path: string, _symbols: Record<string, unknown>) {
  return {
    symbols: new Proxy({}, {
      get: (_target, prop) => {
        return (..._args: unknown[]) => {
          throw new Error(`bun:ffi mock: ${String(prop)}() called outside Bun runtime`);
        };
      },
    }),
    close: () => {},
  };
}

export function ptr(_buf: ArrayBuffer | Uint8Array): number {
  return 0;
}

export function toArrayBuffer(_ptr: number, _offset: number, _length: number): ArrayBuffer {
  return new ArrayBuffer(0);
}
