// Type definitions for the rollbackable transaction and idempotent submission API.

export type TransactionStatus =
    | 'pending'
    | 'running'
    | 'committed'
    | 'rolled-back'
    | 'cancelled'
    | 'failed';

export interface TransactionContext {
    id: string;
    label: string;
    signal: {
        readonly aborted: boolean;
        addEventListener(type: 'abort', listener: () => void): void;
        removeEventListener(type: 'abort', listener: () => void): void;
    };
    cancel(reason?: Error | string): void;
}

export type TransactionCompensator<T = unknown> = (value?: T, transaction?: Transaction) => void | Promise<void>;

export type TransactionPrepare<T = unknown> = (context: TransactionContext) => T | Promise<T>;

export interface TransactionRollbackError {
    name: string;
    error: Error;
}

export interface TransactionResult<T = unknown> {
    id: string;
    label: string;
    status: TransactionStatus;
    cancelled: boolean;
    duplicate: boolean;
    result: T;
    error: Error | null;
    rollbackErrors: TransactionRollbackError[];
    createdAt: number;
    settledAt: number | null;
    duration: number | null;
}

export interface TransactionSnapshotStep {
    name: string;
    ready: boolean;
    compensated: boolean;
}

export interface TransactionSnapshot {
    id: string;
    label: string;
    status: TransactionStatus;
    cancelled: boolean;
    error: string | null;
    rollbackErrors: Array<{ name: string; error: string }>;
    steps: TransactionSnapshotStep[];
    createdAt: number;
    settledAt: number | null;
    duration: number | null;
}

export interface TransactionOptions {
    id?: string;
    label?: string;
    /**
     * An AbortSignal (or a minimal signal with `aborted` and an abort event
     * subscription) used to actively cancel the transaction.
     */
    signal?: AbortSignal | {
        aborted?: boolean;
        addEventListener?(type: 'abort', listener: () => void): void;
        removeEventListener?(type: 'abort', listener: () => void): void;
        on?(type: 'abort', listener: () => void): void;
        removeListener?(type: 'abort', listener: () => void): void;
    };
}

/**
 * A rollbackable transaction (saga coordinator). Steps run in registration order;
 * when a step fails or the transaction is cancelled, the compensations of the
 * completed actions run in reverse order.
 */
export declare class Transaction<T = unknown> {

    constructor(core?: unknown, options?: TransactionOptions);

    readonly id: string;
    readonly label: string;
    status: TransactionStatus;
    error: Error | null;
    result: T | undefined;
    readonly createdAt: number;
    settledAt: number | null;
    rollbackErrors: TransactionRollbackError[];

    readonly cancelled: boolean;
    readonly settled: boolean;

    requestCancel(reason?: Error): TransactionStatus;

    /**
     * Registers a compensation for an effect that has already been applied (journal mode).
     */
    record(name: string, compensate: TransactionCompensator): this;

    /**
     * Adds a staged preparation step with an optional reverse compensation.
     */
    step<S = T>(name: string, prepare: TransactionPrepare<S>, compensate?: TransactionCompensator<S>): this;

    /**
     * Executes all staged steps in order. The returned result descriptor is always
     * resolved; inspect `status` to distinguish commit, rollback, cancellation and
     * partial rollback failure.
     */
    execute(): Promise<TransactionResult<undefined>>;

    /**
     * Runs a single operation; compensations registered via `record()` run if the
     * operation throws or cancellation is requested.
     */
    run<R>(work: (transaction: this) => R | Promise<R>): Promise<TransactionResult<R>>;

    /**
     * Explicitly runs all recorded compensations in reverse order.
     */
    rollback(reason?: Error): Promise<TransactionResult>;

    toResult(status?: TransactionStatus): TransactionResult;

    snapshot(): TransactionSnapshot;
}

export type SubmissionStatus =
    | 'running'
    | 'committed'
    | 'cancelled'
    | 'rolled-back'
    | 'failed'
    | 'duplicate';

export type SubmissionTerminalStatus = Exclude<SubmissionStatus, 'running' | 'duplicate'>;

export interface SubmitOptions {
    label?: string;
    /**
     * Optional cancellation signal. Aborting it produces a `'cancelled'` result
     * after registered compensations have run.
     */
    signal?: AbortSignal;
}

export interface SubmissionResult<T = unknown> {
    key: string;
    status: SubmissionStatus;
    duplicate: boolean;
    /**
     * For duplicate submissions, the terminal status of the original submission.
     */
    originalStatus?: SubmissionTerminalStatus;
    result: T;
    error: Error | null;
    rollbackErrors: TransactionRollbackError[];
    transaction: Transaction;
    createdAt: number;
    settledAt: number | null;
    duration: number | null;
}

export interface SubmissionSnapshot {
    key: string;
    status: SubmissionStatus;
    createdAt: number;
    settledAt: number | null;
    duration: number | null;
    transaction: TransactionSnapshot | null;
}

/**
 * Listener drain outcome. `reason` distinguishes a natural drain (`drained`) from
 * the grace timeout force-closing connections (`timeout`), a cleanStop-disabled
 * close (`clean-disabled`), or a server that was never listening (`not-listening`).
 */
export interface DrainOutcome {
    reason: 'drained' | 'timeout' | 'clean-disabled' | 'not-listening';
    timedOut: boolean;
    drained: boolean;
    timeout: number;
    duration: number;
    forcedConnections: number;
    idleConnectionsEnded: number;
    openConnections: number;
    activeRequests: number;
}

export interface StopOutcome extends DrainOutcome {
    status: 'stopped';
}

export interface ShutdownOptions {
    /**
     * Grace period in milliseconds before active connections are force-destroyed.
     * Defaults to 5000.
     */
    timeout?: number;
    /**
     * Join an in-flight stop promise instead of throwing the phase error when a
     * stop is already running. The `shutdown()` coordinator always coalesces.
     */
    coalesce?: boolean;
}

export interface ShutdownResult extends Partial<Omit<StopOutcome, 'status'>> {
    ok: boolean;
    status: 'stopped' | 'failed';
    duplicate: boolean;
    error?: Error;
    phase?: string;
}
