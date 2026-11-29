import { Bytes, Codec, u32 } from "scale-ts";
import { Gas, OpaqueHash, Report, ServicesStatisticsMapEntry } from "../../types";
import { Entropy } from "../reports/types";
import { ServiceInfo, ValidatorInfo } from "../types";

export type ServiceId = number; // u32
export type AccountId = number; // u32
export type WorkPackageHash = OpaqueHash;
export type WorkReportHash = OpaqueHash;

export const AccountIdCodec = u32;
export const WorkPackageHashCodec = Bytes(32);

export type Reports = Report[];

export interface AccumulateInput {
    slot: number,
    reports: Reports,
}

export type AccumulateOutput = { ok: OpaqueHash | null };

export type ServicesStatistics = ServicesStatisticsMapEntry[];

export interface AccumulateState {
    slot: number,
    entropy: Entropy, // 32 bytes
    ready_queue: ReadyQueue,
    accumulated: AccumulatedQueue,
    privileges: Privileges,
    statistics: ServicesStatistics,
    accounts: Accounts,
    validatorQueue?: ValidatorInfo[],  // ι — threaded through so ΩD designate can set it
}

export type AssignArray = ServiceId[]; // must be of fixed size cores count. 
export interface Privileges {
    bless: ServiceId,
    assign: AssignArray,
    designate: ServiceId,
    register: ServiceId, // TODO add to accumulate pipeline logic
    always_acc: AlwaysAccumulateMapEntry[],
}

export interface SingleReportItem {
    report: Report;
    dependencies: OpaqueHash[]; // discriminator is the length of the array
}

export type AlwaysAccumulateMapEntry = {
    id: ServiceId, // u32
    gas: Gas // u64
}

//------ Ready Queue ------
export type ReadyQueue = ReadyQueueItem[];

export type ReadyQueueItem = ReadyRecord[];

export interface ReadyRecord {
    report: Report,
    dependencies: WorkPackageHashes; // discriminator is the length of the array
}

export type WorkPackageHashes = WorkPackageHash[];

// -----------------------------------


// -------- Accumulated Queue --------
export type AccumulatedQueue = AccumulatedQueueItem[];

export type AccumulatedQueueItem = WorkPackageHash[];

// -----------------------------------

export interface AccumulateStf {
    input: AccumulateInput,
    pre_state: AccumulateState,
    output: AccumulateOutput,
    post_state: AccumulateState
}

export type Accounts = AccountItem[];

export interface AccountItem {
    id: AccountId;  // u32
    data: AccountData;
}


// StorageMapEntry ::= SEQUENCE {
//     -- Storage key (unhashed, as managed by the service code)
//     key ByteSequence,
//     -- Storage value
//     value ByteSequence
// }

export type StorageMap = StorageMapEntry[];
export interface StorageMapEntry {
    key: Uint8Array,
    value: Uint8Array,
}
export interface AccountData {
    service: ServiceInfo,
    storage: StorageMap, // TODO apply to accumulate pipeline logic
    preimages_blob: PreimagesBlob, // TODO apply to accumulate pipeline logic  (legacy)
    preimage_blobs?: PreimagesBlob, // JSON test vector field name
    preimages_status: PreimagesStatus, // TODO apply to accumulate pipeline logic
    preimage_requests?: PreimagesStatus, // JSON test vector field name
    _rawC3?: [Uint8Array, Uint8Array][]; // Raw C3 trie entries for storage lookup (fuzzer traces)
}

export type PreimagesBlob = PreimagesBlobItem[];

export interface PreimagesBlobItem {
    hash: OpaqueHash,
    blob: Uint8Array,
}

export type PreimagesStatus = PreimagesStatusItem[];

export interface PreimagesStatusItem {
    hash: OpaqueHash,
    status: number[],  // sequence of u32s TimeSlots between 0 and 3
}





//----


export interface CodeUpgrade {
    serviceId: number; // u32
    newCodeHash: Uint8Array; // 32 bytes
}
export interface NewService {
    serviceId: number; // u32
    codeHash: Uint8Array; // 32 bytes
}

export interface NewTransfer {
    src: number; // u32
    dest: number; // u32
    amount: bigint; // u64
}

export interface StorageWrites {
    key: Uint8Array;
    value: Uint8Array;
}

export interface AccumulateEphemeral {
    serviceId: number;
    itemCount?: number;              // Number of work items processed in this batch
    hostCallCount?: number;          // Number of host calls for g=10 overhead (B.5)
    newTransfers?: NewTransfer[];
    providedPreimages?: Array<{ target: number; blob: Uint8Array }>; // ΩP provides (GP 12.34-12.39)
    newServices?: NewService[];
    codeUpgrades?: CodeUpgrade[];
    selfTerminated?: boolean;
    commitmentHash?: string;
    actualGasUsed?: Gas;
    codeUnavailable?: boolean;       // B.9: True if code was unavailable (c = ∅)
    storageWrites?: StorageWrites[];
    storageDeletes?: Uint8Array[];
    storageInsertCount?: number;     // Number of writes to NEW keys (vs updates to existing)
    storageValueBytesDelta?: number; // Net change in storage value bytes (positive = growth)
    thresholdBalanceDelta?: bigint;  // 9.8 for protocol overhead
    transferCredit?: bigint;         // Σ t_a of i^T, credited to s in its own context only (GP B.9)
    deletedServices?: number[];      // Service IDs removed via eject
    // Staged ServiceAccount deltas: balance for existing accounts, plus gasAccumulate/
    // gasOnTransfer/rootCodeHash (ΩU upgrade) and full account fields for NEW-created ones.
    stagedAccountUpdates?: Map<number, { balance: bigint; gasAccumulate?: bigint; gasOnTransfer?: bigint; rootCodeHash?: bigint; [k: string]: any }>;
    accumulationOutput?: Uint8Array;  // 32-byte hash yielded by yield() host call (GP B.14)
    designateResult?: Uint8Array;     // ΩD designate raw V×336 validator-key payload → ι (GP B)
    blessResult?: any;                // ΩB bless result {manager,assign,designate,register,alwaysAcc} → χ (GP B.20)
    assignResult?: { queues: Map<number, Uint8Array>; assigners: Map<number, bigint> }; // ΩA → ϕ′[c] + χ′A[c] (GP 12.19)
    ledgerMutations?: Array<{ hash: Uint8Array; z: number; value: Uint8Array | null; op: string }>; // SOLICIT/FORGET a_l deltas
}


export interface ReportContext {
    packageSpec?: {
        hash: Uint8Array;
        length: number;
        erasure_root: Uint8Array;
        exports_root: Uint8Array;
    };
    authorizerHash?: Uint8Array;
    authOutput?: Uint8Array;
    context?: {
        anchor: Uint8Array;
        state_root: Uint8Array;
        beefy_root: Uint8Array;
        lookup_anchor: Uint8Array;
        lookup_anchor_slot: number;
        prerequisites: Uint8Array[];
    };
}


