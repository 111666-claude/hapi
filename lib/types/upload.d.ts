import { Schema } from 'joi';

import { Request } from './request';


/**
 * Stable machine-readable error codes produced by the staged upload chain.
 */
export interface UploadErrorCodes {
    readonly TOO_LARGE: 'UPLOAD_TOO_LARGE';
    readonly MEDIA_TYPE_UNSUPPORTED: 'UPLOAD_MEDIA_TYPE_UNSUPPORTED';
    readonly CONTENT_TYPE_INVALID: 'UPLOAD_CONTENT_TYPE_INVALID';
    readonly CONTENT_TYPE_DUPLICATE: 'UPLOAD_CONTENT_TYPE_DUPLICATE';
    readonly PAYLOAD_TRUNCATED: 'UPLOAD_PAYLOAD_TRUNCATED';
    readonly PAYLOAD_CANCELLED: 'UPLOAD_PAYLOAD_CANCELLED';
    readonly SCHEMA_INVALID: 'UPLOAD_SCHEMA_INVALID';
    readonly SUBMISSION_IN_PROGRESS: 'UPLOAD_SUBMISSION_IN_PROGRESS';
    readonly SUBMISSION_NOT_FOUND: 'UPLOAD_SUBMISSION_NOT_FOUND';
}

export declare const codes: UploadErrorCodes;


/**
 * A pluggable persistence adapter for the idempotent submission registry. The default
 * {@link UploadMemoryStore} is process-local; implementations backed by Redis/SQL only need
 * these three methods.
 */
export interface UploadStore {
    get(key: string): Promise<UploadSubmissionRecord | null> | UploadSubmissionRecord | null;
    set(key: string, record: UploadSubmissionRecord): Promise<void> | void;
    delete(key: string): Promise<boolean | void> | boolean | void;
}


export interface UploadRecordOutcome {
    statusCode: number;
    source: unknown;
    headers?: Record<string, string | string[]>;
}


export interface UploadCancellationDescriptor {
    code?: string;
    statusCode?: number;
}


export interface UploadSubmissionRecord {
    state: 'pending' | 'confirmed' | 'cancelled';
    key: string;
    claimedAt?: number;
    confirmedAt?: number;
    cancelledAt?: number;
    expiresAt?: number;
    owner?: string | null;
    outcome?: UploadRecordOutcome;
    error?: UploadCancellationDescriptor | null;
}


export interface UploadClaimOptions {
    owner?: string | null;
    ttl?: number;
    pendingTimeout?: number;
}


export interface UploadClaimResult {
    status: 'claimed' | 'replay' | 'cancelled';
    record: UploadSubmissionRecord;
}


export interface UploadRegistryOptions {
    store?: UploadStore;
    ttl?: number;
    pendingTimeout?: number;
}


/**
 * Process-local {@link UploadStore} backed by a Map.
 */
export declare class UploadMemoryStore implements UploadStore {
    constructor();
    get(key: string): UploadSubmissionRecord | null;
    set(key: string, record: UploadSubmissionRecord): void;
    delete(key: string): boolean;
    clear(): void;
    size(): number;
}


/**
 * State machine for idempotent upload submissions:
 * pending -> confirmed (replayable outcome) or cancelled (distinguishable tombstone).
 * Stale pending claims older than `pendingTimeout` are recoverable.
 */
export declare class UploadRegistry {
    constructor(options?: UploadRegistryOptions);

    readonly store: UploadStore;
    readonly ttl: number;
    readonly pendingTimeout: number;

    get(key: string): Promise<UploadSubmissionRecord | null>;
    claim(key: string, meta?: UploadClaimOptions): Promise<UploadClaimResult>;
    confirm(key: string, outcome: UploadRecordOutcome, options?: { ttl?: number }): Promise<UploadSubmissionRecord>;
    cancel(key: string, descriptor?: UploadCancellationDescriptor | null, options?: { ttl?: number }): Promise<UploadSubmissionRecord | null>;
    release(key: string): Promise<void>;
}


/**
 * Configuration for the optional `upload` route option. When present (or `true`), the route
 * uses the consolidated staged chain (receive -> media/size guard -> decode -> schema
 * validation -> idempotency claim) before authentication access, pre-handler extensions and
 * the handler. When omitted or `false`, the historical pipeline is unchanged.
 */
export interface RouteOptionsUpload {
    /**
     * Maximum accepted payload size in bytes at the read stage. Defaults to
     * `route.options.payload.maxBytes`.
     */
    maxBytes?: number | undefined;

    /**
     * Allowed media types (mime strings). Defaults to `route.options.payload.allow`.
     */
    allow?: string[] | undefined;

    /**
     * Payload schema compiled with the route/configured validator. Defaults to the route's
     * `validate.payload` rule.
     */
    schema?: Schema | Record<string, unknown> | unknown[] | boolean | null | undefined;

    /**
     * Validator used to compile `schema` when it is not already a compiled schema.
     */
    validator?: object | undefined;

    /**
     * Idempotent submission handling. `false` (the default) disables it; `true` uses the
     * server-wide registry and the `idempotency-key` request header.
     */
    idempotency?: false | true | RouteOptionsUploadIdempotency | undefined;
}


export interface RouteOptionsUploadIdempotency {
    /**
     * Header name carrying the idempotency key (default `idempotency-key`) or a function
     * deriving the key from the request. Returning a falsy value disables idempotency for
     * that request.
     */
    key?: string | ((request: Request) => string | null | undefined) | undefined;

    /**
     * Explicit registry to use. Defaults to the server-wide `server.uploads` registry.
     */
    registry?: UploadRegistry | undefined;

    /**
     * Custom store used to construct a per-route registry when `registry` is not provided.
     */
    store?: UploadStore | undefined;

    /**
     * Retention time in milliseconds for confirmed/cancelled records (default 24h).
     */
    ttl?: number | undefined;

    /**
     * Time in milliseconds after which a pending claim is considered stale and recoverable
     * (default 5m).
     */
    pendingTimeout?: number | undefined;

    /**
     * Response header set to `1` on a replayed outcome and `0` on the first confirmation
     * (default `x-idempotency-replay`).
     */
    replayHeader?: string | undefined;

    /**
     * `route` (default) namespaces keys by method and path; `global` uses the raw key.
     */
    scope?: 'route' | 'global' | undefined;
}


export interface UploadError extends Error {
    isBoom: true;
    output: {
        statusCode: number;
        payload: {
            statusCode: number;
            error: string;
            message: string;
            code: string;
            [key: string]: unknown;
        };
        headers: Record<string, string>;
    };
}


/**
 * The `Hapi.Upload` namespace exported by the framework.
 */
export interface UploadModule {
    readonly codes: UploadErrorCodes;
    readonly Registry: typeof UploadRegistry;
    readonly MemoryStore: typeof UploadMemoryStore;

    createRegistry(options?: UploadRegistryOptions): UploadRegistry;

    error(code: string, message: string, statusCode?: number): UploadError;
    tooLarge(limit: number): UploadError;
    duplicateContentType(): UploadError;
    invalidContentType(message?: string): UploadError;
    unsupportedMediaType(mime?: string): UploadError;
    truncated(): UploadError;
    cancelled(statusCode?: number): UploadError;
    submissionInProgress(): UploadError;

    contentTypeValues(request: Request): unknown[];
    guardContentType(request: Request, options?: {
        allow?: string[] | null;
        override?: string;
        defaultContentType?: string;
    }): { mime: string; charset?: string; boundary?: string };

    sanitize<T>(err: T): T;
    classifyFailure(err: unknown, request: Request, track?: unknown, options?: { stableCodes?: boolean }): unknown;

    readPayload(request: Request, options?: {
        parseOptions?: unknown;
        allow?: string[] | null;
        stableCodes?: boolean;
    }): Promise<unknown>;

    drainRequest(request: Request): Promise<void>;
    releaseStream(request: Request): Promise<void>;
    configure(config: RouteOptionsUpload | boolean | undefined, route: unknown): RouteOptionsUpload | null;
    ingest(request: Request): Promise<unknown>;
    commit(request: Request): Promise<void>;
}


export declare const Upload: UploadModule;
