'use strict';

const Hoek = require('@hapi/hoek');


const Status = Object.freeze({
    PENDING: 'pending',                                                                     // Created, no work executed yet
    RUNNING: 'running',                                                                     // Preparations executing
    COMMITTED: 'committed',                                                                 // All preparations succeeded and confirmed
    ROLLED_BACK: 'rolled-back',                                                             // A preparation failed, compensations ran
    CANCELLED: 'cancelled',                                                                 // Actively cancelled, compensations ran
    FAILED: 'failed'                                                                        // Terminal state with compensation errors
});


const internals = {
    seq: 0
};


// Rollbackable transaction (saga) coordinator.
//
// A transaction records ordered preparation steps, each with an optional compensation
// (undo) action. When a step fails or the transaction is cancelled, the compensations
// of the steps that already succeeded run in reverse registration order. A journal
// (`record()`) is also supported for effects that have already been applied by the
// caller and only need an undo function.

class Transaction {

    constructor(core, options = {}) {

        this.core = core ?? null;
        this.id = options.id ?? `transaction-${++internals.seq}-${Date.now().toString(36)}`;
        this.label = options.label ?? this.id;
        this.status = Status.PENDING;
        this.error = null;
        this.result = undefined;
        this.createdAt = Date.now();
        this.settledAt = null;
        this.rollbackErrors = [];

        this._actions = [];                                                                     // { name, prepare, compensate, ready, value }
        this._cancelRequested = false;
        this._cancelReason = null;
        this._abortListener = null;

        if (options.signal) {
            this._bindSignal(options.signal);
        }
    }

    get cancelled() {

        return this._cancelRequested;
    }

    get settled() {

        return this.status === Status.COMMITTED ||
            this.status === Status.ROLLED_BACK ||
            this.status === Status.CANCELLED ||
            this.status === Status.FAILED;
    }

    _bindSignal(signal) {

        if (signal.aborted) {
            this.requestCancel();
            return;
        }

        const onAbort = () => {

            this.requestCancel(signal.reason ?? new Error(`Transaction "${this.label}" cancelled`));
        };

        if (typeof signal.addEventListener === 'function') {
            signal.addEventListener('abort', onAbort, { once: true });
            this._abortListener = () => signal.removeEventListener?.('abort', onAbort);
        }
        else if (typeof signal.on === 'function') {
            signal.on('abort', onAbort);
            this._abortListener = () => signal.removeListener?.('abort', onAbort);
        }
    }

    // Requests active cancellation. The cancellation takes effect at the next step
    // boundary (or after the current `run()` operation settles); completed steps are
    // compensated just like a failure.
    requestCancel(reason) {

        if (this.settled) {
            return this.status;
        }

        this._cancelRequested = true;
        this._cancelReason = reason ?? new Error(`Transaction "${this.label}" cancelled`);

        return this.status;
    }

    // Journal-style registration of a compensation for an effect already applied.
    record(name, compensate) {

        Hoek.assert(typeof name === 'string', 'Transaction record() requires a string name');
        Hoek.assert(name.length > 0, 'Transaction record() requires a non-empty name');
        Hoek.assert(typeof compensate === 'function', `Transaction compensation for "${name}" must be a function`);
        Hoek.assert(!this.settled, `Cannot record compensation on settled transaction "${this.label}" (${this.status})`);

        this._actions.push({ name, compensate, ready: true });

        return this;
    }

    // Staged step: `prepare` runs during execute(); `compensate` runs in reverse order
    // if a later step fails or the transaction is cancelled.
    step(name, prepare, compensate) {

        Hoek.assert(typeof name === 'string', 'Transaction step() requires a string name');
        Hoek.assert(name.length > 0, 'Transaction step() requires a non-empty name');
        Hoek.assert(typeof prepare === 'function', `Transaction step "${name}" requires a prepare function`);
        Hoek.assert(compensate === undefined || typeof compensate === 'function', `Transaction step "${name}" compensation must be a function`);
        Hoek.assert(!this.settled, `Cannot add step to settled transaction "${this.label}" (${this.status})`);

        this._actions.push({ name, prepare, compensate, ready: false });

        return this;
    }

    // Execute all staged steps in registration order.
    async execute() {

        Hoek.assert(this.status === Status.PENDING, `Transaction "${this.label}" has already been executed (${this.status})`);

        this.status = Status.RUNNING;

        try {
            for (const action of this._actions) {
                if (action.prepare) {
                    if (this._cancelRequested) {
                        throw this._cancelReason;
                    }

                    action.value = await action.prepare(this._context());
                    action.ready = true;
                }
            }

            if (this._cancelRequested) {
                throw this._cancelReason;
            }

            this.status = Status.COMMITTED;
            this.result = undefined;
            this.settledAt = Date.now();

            return this.toResult(Status.COMMITTED);
        }
        catch (err) {
            this.error = err;
            await this._compensate(this._actions.filter((action) => action.ready));
            this._finishFailure();

            return this.toResult(this.status);
        }
    }

    // Run a single operation function. The operation may register compensations with
    // `tx.record()`; they run in reverse order if the operation throws or cancellation
    // was requested.
    async run(work) {

        Hoek.assert(typeof work === 'function', 'Transaction run() requires an operation function');
        Hoek.assert(this.status === Status.PENDING, `Transaction "${this.label}" has already been executed (${this.status})`);

        this.status = Status.RUNNING;

        try {
            const value = await work(this);

            if (this._cancelRequested) {
                throw this._cancelReason;
            }

            this.result = value;
            this.status = Status.COMMITTED;
            this.settledAt = Date.now();

            return this.toResult(Status.COMMITTED);
        }
        catch (err) {
            this.error = err;
            await this._compensate(this._actions.filter((action) => action.ready));
            this._finishFailure();

            return this.toResult(this.status);
        }
    }

    // Explicitly roll back every recorded compensation (journal mode).
    async rollback(reason) {

        Hoek.assert(this.status !== Status.COMMITTED, `Cannot roll back committed transaction "${this.label}"`);

        if (this.settled) {
            return this.toResult(this.status);
        }

        this.error = reason ?? new Error(`Transaction "${this.label}" rolled back`);

        await this._compensate(this._actions.filter((action) => action.ready));

        this.settledAt = Date.now();
        this.status = this.rollbackErrors.length ? Status.FAILED : Status.ROLLED_BACK;

        return this.toResult(this.status);
    }

    _finishFailure() {

        this.settledAt = Date.now();
        this.status = this.rollbackErrors.length ? Status.FAILED
            : this._cancelRequested ? Status.CANCELLED
                : Status.ROLLED_BACK;
    }

    async _compensate(actions) {

        for (let i = actions.length - 1; i >= 0; --i) {
            const action = actions[i];

            if (!action.compensate) {
                continue;
            }

            try {
                await action.compensate(action.value, this);
            }
            catch (err) {
                this.rollbackErrors.push({ name: action.name, error: err });
            }
        }

        if (this._abortListener) {
            this._abortListener();
            this._abortListener = null;
        }
    }

    _context() {

        return {
            id: this.id,
            label: this.label,
            signal: this._signalLike(),
            cancel: (reason) => this.requestCancel(reason)
        };
    }

    _signalLike() {

        const self = this;

        return {
            get aborted() {

                return self._cancelRequested;
            },
            addEventListener: (type, listener) => {

                if (self._cancelRequested) {
                    listener();
                }
            },
            removeEventListener: () => { }
        };
    }

    // Distinguishable, recoverable result descriptor. The original error and any
    // compensation errors are retained so callers can inspect or retry.
    toResult(status = this.status) {

        return {
            id: this.id,
            label: this.label,
            status,
            cancelled: this._cancelRequested,
            duplicate: false,
            result: this.result,
            error: this.error,
            rollbackErrors: this.rollbackErrors.slice(),
            createdAt: this.createdAt,
            settledAt: this.settledAt,
            duration: this.settledAt ? this.settledAt - this.createdAt : null
        };
    }

    // Plain, JSON-safe record suitable for persistence or recovery lookups.
    snapshot() {

        return {
            id: this.id,
            label: this.label,
            status: this.status,
            cancelled: this._cancelRequested,
            error: this.error ? (this.error.message ?? String(this.error)) : null,
            rollbackErrors: this.rollbackErrors.map((entry) => ({
                name: entry.name,
                error: entry.error?.message ?? String(entry.error)
            })),
            steps: this._actions.map((action) => ({ name: action.name, ready: action.ready, compensated: !!action.compensate })),
            createdAt: this.createdAt,
            settledAt: this.settledAt,
            duration: this.settledAt ? this.settledAt - this.createdAt : null
        };
    }
}


module.exports = {
    Transaction,
    Status
};
