import { HostEnvInterface } from "../../hostEnvInterface";
import { ServiceAccount, ServiceId } from "../../types";

// return the effective merged view of xs in Accumulate.
// If there is a staged delta for xs, return that; else fall back to committed
export function getMergedXs(env: HostEnvInterface): ServiceAccount | undefined {
  const xe = env.acc?.allocator?.env;
  const xsId = xe?.currentServiceId;
  if (xsId === undefined) return undefined;
  if (xe?.deleted?.has(xsId)) return undefined;

  const staged = xe?.deltas?.get(xsId) as ServiceAccount | undefined;
  return staged ?? env.getService(xsId);
}

// GP 9.8: a_i and a_o are functions of the live storage a_s, so writes earlier in
// this invocation must be visible to later ΩW/ΩI. The account header holds the
// pre-invocation values; the running change is tracked on the env by ΩW.
export function noteStorageChange(env: HostEnvInterface, items: bigint, octets: bigint): void {
  const d = ((env as any)._storageFootprint ??= { items: 0n, octets: 0n });
  d.items += items;
  d.octets += octets;
}

export function withLiveFootprint(env: HostEnvInterface, id: ServiceId, acct: ServiceAccount): ServiceAccount {
  const d = (env as any)._storageFootprint as { items: bigint; octets: bigint } | undefined;
  if (!d || id !== env.acc?.allocator?.env?.currentServiceId) return acct;
  return {
    ...acct,
    storageItems: Number(BigInt(acct.storageItems ?? 0) + d.items),
    storedOctets: (acct.storedOctets ?? 0n) + d.octets,
    threshold: undefined,
  } as ServiceAccount;
}

// return only the staged view for a given id (non-xs) in Accumulate.
// No fallback to committed state. 
export function getStagedOnly(env: HostEnvInterface, id: ServiceId): ServiceAccount | undefined {
  const xe = env.acc?.allocator?.env;
  if (!xe) return undefined;
  if (xe.deleted?.has(id)) return undefined;
  const staged = xe.deltas.get(id) as ServiceAccount | undefined;
  return staged ?? env.getService(id);
}
  
// stage a mutated account into (xe).d
export function stageAccount(env: HostEnvInterface, id: bigint, acct: ServiceAccount): void {
  const xe = env.acc.allocator.env;
  if (!(xe.deltas instanceof Map))  xe.deltas  = new Map<bigint, ServiceAccount>();
  if (!(xe.deleted instanceof Set)) xe.deleted = new Set<bigint>();
  xe.deleted?.delete(id);
  env.acc.allocator.env.deltas.set(id, acct);
}

export function stageTombstone(env: HostEnvInterface, id: ServiceId): void {
  const xe = env.acc.allocator.env;
  xe.deleted ??= new Set<ServiceId>();
  xe.deleted.add(id);
  xe.deltas.delete(id);
}


export function serviceExistsInAccumulate(env: HostEnvInterface, id: bigint): boolean {
  const xe = env.acc.allocator.env;
  if (xe.deleted?.has(id)) return false;
  return xe.deltas.has(id) || (env.hasService?.(id) ?? false);
}


// // previously used and is just like getStagedOnly but with fallback to committed
// export function getOverlayChangeSet(env: HostEnvInterface, id: bigint): ServiceAccount | undefined {

//   const xe = env.acc.allocator.env;
//   if (!xe) return env.getService(id); 
//   if (xe.deleted?.has(id)) return undefined;
//   const staged = env.acc.allocator.env.deltas.get(id) as ServiceAccount | undefined;

//   return staged ?? env.getService(id);
// }

export function ledgerGet(
  acct: ServiceAccount | undefined,
  hHex: string,
  idx: number
): Uint8Array | undefined {
  return acct?.ledger?.get(hHex)?.get(idx);
}

export function ledgerPut(
  acct: ServiceAccount,
  hHex: string,
  idx: number,
  value: Uint8Array
) {
  acct.ledger ??= new Map();
  let inner = acct.ledger.get(hHex);
  if (!inner) {
    inner = new Map();
    acct.ledger.set(hHex, inner);
  }
  inner.set(idx, value);
}
