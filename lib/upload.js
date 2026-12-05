'use strict';

const Boom = require('@hapi/boom');
const Bounce = require('@hapi/bounce');
const Content = require('@hapi/content');
const Hoek = require('@hapi/hoek');
const Subtext = require('@hapi/subtext');

const Streams = require('./streams');
const Validation = require('./validation');


const internals = {
    codes: {
        TOO_LARGE: 'UPLOAD_TOO_LARGE',
        MEDIA_TYPE_UNSUPPORTED: 'UPLOAD_MEDIA_TYPE_UNSUPPORTED',
        CONTENT_TYPE_INVALID: 'UPLOAD_CONTENT_TYPE_INVALID',
        CONTENT_TYPE_DUPLICATE: 'UPLOAD_CONTENT_TYPE_DUPLICATE',
        PAYLOAD_TRUNCATED: 'UPLOAD_PAYLOAD_TRUNCATED',
        PAYLOAD_CANCELLED: 'UPLOAD_PAYLOAD_CANCELLED',
        SCHEMA_INVALID: 'UPLOAD_SCHEMA_INVALID',
        SUBMISSION_IN_PROGRESS: 'UPLOAD_SUBMISSION_IN_PROGRESS',
        SUBMISSION_NOT_FOUND: 'UPLOAD_SUBMISSION_NOT_FOUND'
    },

    // Stream/network error codes that mean the client went away or reset the connection
    cancelCodes: new Set(['ECONNRESET', 'EPIPE', 'ECANCELED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED']),

    // Parser/stream signals that mean the framed body ended before it was complete
    truncationPattern: /(premature|unexpected (?:end|eof)|incomplete|truncat|HPE_|Parse Error)/i,

    defaultIdempotencyKeyHeader: 'idempotency-key',
    defaultReplayHeader: 'x-idempotency-replay',
    registryTtl: 24 * 60 * 60 * 1000,
    pendingTimeout: 5 * 60 * 1000
};


exports.codes = internals.codes;


/*
    Stable error construction.

    Every upload error carries a machine readable `code` in the response payload and a fixed,
    generic message. The submitted payload and any request header values are never copied into
    the error (see internals.sanitize), so validation/parse failures cannot leak sensitive
    content through the response or the logged error object.
*/

exports.error = function (code, message, statusCode = 400) {

    const error = new Boom.Boom(message, { statusCode });
    error.output.payload.code = code;
    return error;
};


exports.tooLarge = function (limit) {

    // The legacy message only embeds the configured limit, never the payload
    return exports.error(internals.codes.TOO_LARGE, `Payload content length greater than maximum allowed: ${limit}`, 413);
};


exports.duplicateContentType = function () {

    return exports.error(internals.codes.CONTENT_TYPE_DUPLICATE, 'Multiple Content-Type headers are not allowed', 400);
};


exports.invalidContentType = function (message) {

    return exports.error(internals.codes.CONTENT_TYPE_INVALID, message || 'Invalid content-type header', 400);
};


exports.unsupportedMediaType = function (mime) {

    // Do not echo the offending media type (it is request-controlled and may carry parameters)
    return exports.error(internals.codes.MEDIA_TYPE_UNSUPPORTED, 'Unsupported Media Type', 415);
};


exports.truncated = function () {

    return exports.error(internals.codes.PAYLOAD_TRUNCATED, 'Request payload is truncated', 400);
};


exports.cancelled = function (statusCode = 499) {

    return exports.error(internals.codes.PAYLOAD_CANCELLED, 'Request payload was cancelled by the client', statusCode);
};


exports.submissionInProgress = function () {

    return exports.error(internals.codes.SUBMISSION_IN_PROGRESS, 'A submission with this idempotency key is already in progress', 409);
};


/*
    Header inspection.

    Node's HTTP parser folds duplicate headers into req.headers (and may deduplicate identical
    Content-Type values), while req.rawHeaders retains every wire header line. Duplicate
    Content-Type must therefore be detected from rawHeaders instead of req.headers.
*/

exports.contentTypeValues = function (request) {

    const values = [];
    const req = request.raw && request.raw.req;
    const rawHeaders = req && req.rawHeaders;

    // Real sockets retain every wire header line in rawHeaders, including duplicates Node
    // folds/deduplicates in req.headers.
    if (Array.isArray(rawHeaders)) {
        for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
            if (String(rawHeaders[i]).toLowerCase() === 'content-type') {
                values.push(rawHeaders[i + 1]);
            }
        }
    }

    // Injection/mock requests may represent multiple header lines as an array; each element
    // is a separate header line and must be counted (identical values still mean duplicates).
    const merged = request.headers ? request.headers['content-type'] : undefined;
    if (Array.isArray(merged)) {
        for (const value of merged) {
            values.push(value);
        }
    }
    else if (typeof merged === 'string' &&
        values.length === 0) {

        values.push(merged);
    }

    return values;
};


exports.guardContentType = function (request, options = {}) {

    const values = exports.contentTypeValues(request);
    if (values.length > 1) {
        throw exports.duplicateContentType();
    }

    const header = options.override ||
        (request.headers && request.headers['content-type']) ||
        options.defaultContentType ||
        'application/octet-stream';

    if (typeof header !== 'string') {
        throw exports.invalidContentType('Invalid content-type header');
    }

    let parsed;
    try {
        parsed = Content.type(header);
    }
    catch (err) {
        if (Boom.isBoom(err)) {
            err.output.payload.code = internals.codes.CONTENT_TYPE_INVALID;
            internals.sanitize(err);
            throw err;
        }

        throw exports.invalidContentType(err && err.message);
    }

    if (options.allow &&
        options.allow.length &&
        options.allow.indexOf(parsed.mime) === -1) {

        throw exports.unsupportedMediaType(parsed.mime);
    }

    return parsed;
};


/*
    Remove request-controlled raw content from errors before they are logged or returned.
    Subtext attaches the raw body to JSON parse and unsupported-media errors as `error.raw`;
    that property is never part of Boom's output payload but must not ride along on the error
    object (and therefore into request/log events).
*/

internals.sanitize = exports.sanitize = function (err) {

    if (!err || typeof err !== 'object') {
        return err;
    }

    if (Object.prototype.hasOwnProperty.call(err, 'raw')) {
        delete err.raw;
    }

    // Boom wraps the original cause as `data`; keep the cause for internal logging but never
    // copy request payloads into the public output payload.
    if (err.output && err.output.payload) {
        const payload = err.output.payload;
        for (const key of ['raw', 'payload', 'body']) {
            if (payload[key] !== undefined && typeof payload[key] !== 'string') {
                delete payload[key];
            }
        }
    }

    return err;
};


/*
    Passive byte/state tracking for the raw request stream.

    The data listener only counts chunks (every reader, including Subtext/Wreck, keeps receiving
    the same chunks). It is removed as soon as the read settles so it never changes stream mode
    for the drain/release logic.
*/

internals.track = function (request) {

    const req = request.raw.req;
    const state = {
        bytes: 0,
        aborted: false,
        reset: false,
        ended: false
    };

    const onData = (chunk) => {

        state.bytes += chunk && chunk.length ? chunk.length : 0;
    };

    const onAborted = () => {

        state.aborted = true;
    };

    const onError = (err) => {

        if (err && internals.cancelCodes.has(err.code)) {
            state.reset = true;
        }
    };

    const onEnd = () => {

        state.ended = true;
    };

    req.on('data', onData);
    req.on('aborted', onAborted);
    req.on('error', onError);
    req.on('end', onEnd);

    return {
        state,
        stop() {

            req.removeListener('data', onData);
            req.removeListener('aborted', onAborted);
            req.removeListener('error', onError);
            req.removeListener('end', onEnd);
        }
    };
};


internals.contentLength = function (headers) {

    const value = headers && headers['content-length'];
    if (value === undefined || value === null || Array.isArray(value)) {
        return null;
    }

    const length = parseInt(value, 10);
    return Number.isFinite(length) && length >= 0 ? length : null;
};


internals.disconnectStatusCode = function (request) {

    const configured = request.route &&
        request.route.settings &&
        request.route.settings.response &&
        request.route.settings.response.disconnectStatusCode;

    return configured ?? 499;
};


/*
    Classify a read failure into one of the stable upload error classes. Already-stable Boom
    errors (size, media type, content type) are sanitized and returned unchanged.
*/

internals.classify = function (err, request, track, options = {}) {

    internals.sanitize(err);

    if (Boom.isBoom(err)) {
        if (options.stableCodes && err.output && err.output.payload && !err.output.payload.code) {
            if (err.output.statusCode === 413) {
                err.output.payload.code = internals.codes.TOO_LARGE;
            }
            else if (err.output.statusCode === 415) {
                err.output.payload.code = internals.codes.MEDIA_TYPE_UNSUPPORTED;
            }
            else if (err.output.statusCode === 400 && /content-type/i.test(err.message)) {
                err.output.payload.code = internals.codes.CONTENT_TYPE_INVALID;
            }
        }

        return err;
    }

    const state = track ? track.state : null;
    const req = request.raw.req;
    const cancelled = !!(state && (state.aborted || state.reset)) ||
        req.aborted === true ||
        (err && internals.cancelCodes.has(err.code));

    if (cancelled) {
        return exports.cancelled(internals.disconnectStatusCode(request));
    }

    const expected = internals.contentLength(request.headers);
    const incompleteLength = expected !== null && state && state.bytes < expected;
    const message = err && err.message ? String(err.message) : '';

    if (incompleteLength || internals.truncationPattern.test(message)) {
        return exports.truncated();
    }

    return err;
};


// Exposed for custom ingestion integrations and unit testing of the error classification
exports.classifyFailure = internals.classify;


/*
    Release the request stream after a terminal read failure. This matches the framework's
    historical payload-error handling: actively drain the unconsumed body (Streams.drain removes
    its listeners when the stream settles) so the error response can still be written and the
    connection can be reused or cleanly closed by the transmit layer. The stream is never
    force-destroyed here, because that would tear down the socket the error reply is written
    to; stalled clients are reaped by the route/socket and payload timeouts.
*/

exports.releaseStream = async function (request) {

    if (request._uploadTrack) {
        request._uploadTrack.stop();
        request._uploadTrack = null;
    }

    await exports.drainRequest(request);
};


/*
    The hardened shared payload stage. This is the same contract as route.js's historical
    internals.payload (expect-continue, Subtext parse, drain on failure, payload failAction)
    plus duplicate Content-Type detection, stable classification and sanitized errors.
*/

exports.readPayload = async function (request, options = {}) {

    if (request.method === 'get' ||
        request.method === 'head') {            // When route.method is '*'

        return;
    }

    if (request.payload !== undefined) {
        return exports.drainRequest(request);
    }

    if (request._expectContinue) {
        request._expectContinue = false;
        request.raw.res.writeContinue();
    }

    const payloadSettings = request.route.settings.payload;
    const parseOptions = options.parseOptions ?? payloadSettings;

    // Media type / duplicate header validation before any body bytes are decoded
    try {
        exports.guardContentType(request, {
            allow: options.allow ?? parseOptions.allow,
            override: parseOptions.override,
            defaultContentType: parseOptions.defaultContentType
        });
    }
    catch (guardErr) {
        internals.sanitize(guardErr);
        await exports.releaseStream(request);
        request.mime = guardErr.mime ?? null;
        request.payload = null;

        return request._core.toolkit.failAction(request, payloadSettings.failAction, guardErr, { tags: ['payload', 'error'] });
    }

    const track = internals.track(request);
    request._uploadTrack = track;

    try {
        const { payload, mime } = await Subtext.parse(request.raw.req, request._tap(), parseOptions);

        track.stop();
        request._uploadTrack = null;

        request._isPayloadPending = !!(payload && payload._readableState);
        request.mime = mime;
        request.payload = payload;
    }
    catch (err) {
        // System errors (TypeError, assertion, ...) keep the framework's original behavior
        Bounce.rethrow(err, 'system');

        const classified = internals.classify(err, request, track, { stableCodes: options.stableCodes });

        await exports.releaseStream(request);

        request.mime = classified.mime ?? err.mime ?? null;
        request.payload = null;

        return request._core.toolkit.failAction(request, payloadSettings.failAction, classified, { tags: ['payload', 'error'] });
    }
};


exports.drainRequest = async function (request) {

    // Flush out any pending request payload not consumed due to errors / custom payload
    if (request._expectContinue) {
        request._isPayloadPending = false;
        request._expectContinue = false;
    }

    if (request._isPayloadPending) {
        await Streams.drain(request.raw.req);
        request._isPayloadPending = false;
    }
};


/*
    Route policy normalization. Called once while constructing an upload-enabled route.
*/

exports.configure = function (config, route) {

    if (!config || config === false) {
        return null;
    }

    // Shallow copy: the idempotency block may carry live registry/store instances that must
    // keep their prototype and identity.
    const policy = typeof config === 'object' ? Object.assign({}, config) : {};
    const payloadSettings = route.settings.payload ?? {};

    policy.maxBytes = policy.maxBytes ?? payloadSettings.maxBytes;
    policy.allow = policy.allow ?? payloadSettings.allow ?? null;

    // The schema is compiled by Route._setupValidation() into validate.payload unless the
    // upload block supplies its own schema/validator.
    if (policy.schema !== undefined) {
        policy.schema = Validation.compile(policy.schema, policy.validator ?? route.settings.validate.validator, route.realm, route._core);
        route.settings.validate.payload = policy.schema;
    }
    else {
        policy.schema = route.settings.validate.payload;
    }

    policy.idempotency = internals.configureIdempotency(policy.idempotency, route);

    return policy;
};


internals.configureIdempotency = function (config, route) {

    if (!config) {
        return null;
    }

    const options = config === true ? {} : Object.assign({}, config);

    options.key = options.key ?? internals.defaultIdempotencyKeyHeader;
    options.replayHeader = options.replayHeader ?? internals.defaultReplayHeader;
    options.ttl = options.ttl ?? internals.registryTtl;
    options.pendingTimeout = options.pendingTimeout ?? internals.pendingTimeout;
    options.scope = options.scope ?? 'route';

    if (!options.registry) {
        if (options.store) {
            options.registry = new exports.Registry({ store: options.store, ttl: options.ttl, pendingTimeout: options.pendingTimeout });
        }
        else {
            options.registry = route._core.uploads;
        }
    }

    return options;
};


internals.idempotencyKey = function (request, config) {

    if (typeof config.key === 'function') {
        const key = config.key(request);
        return key ? String(key) : null;
    }

    const headerName = String(config.key).toLowerCase();
    const value = request.headers[headerName];

    if (Array.isArray(value)) {
        return value.length ? String(value[0]) : null;
    }

    return value ? String(value) : null;
};


internals.namespacedKey = function (request, key, scope) {

    if (scope === 'global') {
        return key;
    }

    return `${request.method.toUpperCase()} ${request.route.path}#${key}`;
};


/*
    The consolidated staging chain step for upload-enabled routes.

    Receive -> media/size guard -> decode -> schema validation -> idempotency claim all run
    inside this single lifecycle step, before the authentication access step, pre-handler
    extensions and the handler. The handler only ever sees a request whose complete payload has
    passed every gate.
*/

exports.ingest = async function (request) {

    // request.route is the public route view; the normalized policy lives on the internal Route
    const policy = request._route && request._route._upload;
    if (!policy) {
        return exports.readPayload(request);
    }

    if (request.method === 'get' ||
        request.method === 'head') {

        return;
    }

    // Read, decode and run the media-type / size gates with the upload policy overrides
    const parseOptions = Object.assign({}, request.route.settings.payload, {
        maxBytes: policy.maxBytes,
        allow: policy.allow
    });

    const readResult = await exports.readPayload(request, { parseOptions, allow: policy.allow, stableCodes: true });

    // A payload failAction may return a takeover/error response instead of throwing
    if (readResult !== undefined) {
        return readResult;
    }

    // Schema validation using the route's compiled validator/schema and failAction
    if (request.route.settings.validate.payload) {
        const validationResult = await Validation.payload(request);
        if (validationResult !== undefined) {
            return validationResult;
        }
    }

    // Idempotent submission claim (after the complete payload has passed validation)
    const idem = policy.idempotency;
    if (!idem) {
        return;
    }

    const rawKey = internals.idempotencyKey(request, idem);
    if (!rawKey) {
        return;
    }

    const key = internals.namespacedKey(request, rawKey, idem.scope);

    let claim;
    try {
        claim = await idem.registry.claim(key, { owner: request.info.id, ttl: idem.ttl, pendingTimeout: idem.pendingTimeout });
    }
    catch (err) {
        internals.sanitize(err);
        return err;
    }

    if (claim.status === 'replay') {
        return internals.replayConfirmed(request, idem, claim.record);
    }

    if (claim.status === 'cancelled') {
        const descriptor = claim.record.error || {};
        return exports.cancelled(descriptor.statusCode ?? internals.disconnectStatusCode(request));
    }

    // claim.status === 'claimed'
    const activeClaim = { registry: idem.registry, key, config: idem };
    request._uploadClaim = activeClaim;

    // Active client cancellation before the operation commits records a distinguishable
    // cancelled outcome instead of leaving a pending claim behind. Two signals are covered:
    // the request 'aborted' path (emits request 'disconnect') and the response socket closing
    // while the handler is still running (the body was already fully received).
    const markCancelled = () => {

        if (request._uploadClaim !== activeClaim) {
            return;                                      // Already committed or released
        }

        request._uploadClaim = null;

        idem.registry.cancel(key, {
            code: internals.codes.PAYLOAD_CANCELLED,
            statusCode: internals.disconnectStatusCode(request)
        }, { ttl: idem.ttl }).catch(Hoek.ignore);
    };

    if (request.events && typeof request.events.once === 'function') {
        request.events.once('disconnect', markCancelled);
    }

    request.raw.res.once('close', markCancelled);
};


internals.replayConfirmed = function (request, config, record) {

    const outcome = record.outcome || {};
    const response = request.generateResponse(outcome.source);

    response.code(outcome.statusCode ?? 200);

    if (outcome.headers) {
        for (const [name, value] of Object.entries(outcome.headers)) {
            response.header(name, value);
        }
    }

    // The stored outcome may carry the first-request marker ('0'); the replay marker wins.
    response.header(config.replayHeader, '1');

    // Lifecycle-returned responses are normally prepared by the toolkit; prepare the replay
    // response here so the marshal cycle can serialize it.
    response._prepare();
    response.takeover();
    return response;
};


/*
    Commit step, run from the post-cycle for upload routes with idempotency enabled.

    A confirmed response records the outcome for replay; any error/takeover-free failure
    releases the claim so a retry with the same key is recoverable. Client disconnect is
    handled separately (cancelled tombstone) because the post-cycle is skipped when the
    request context is gone.
*/

exports.commit = async function (request) {

    const claim = request._uploadClaim;
    if (!claim) {
        return;
    }

    const { registry, key } = claim;
    const response = request.response;

    if (!response ||
        response.isBoom ||
        (typeof response.statusCode === 'number' && response.statusCode >= 400)) {

        await registry.release(key);
        request._uploadClaim = null;
        return;
    }

    const outcome = {
        statusCode: response.statusCode ?? 200,
        source: response.source,
        headers: response.headers ? Hoek.clone(response.headers) : undefined
    };

    response.header(claim.config.replayHeader, '0');

    await registry.confirm(key, outcome, { ttl: claim.config.ttl });
    request._uploadClaim = null;
};


/*
    Pluggable in-memory store for the submission registry. The store interface is deliberately
    tiny (get/set/delete) so a Redis/SQL adapter can be supplied via idempotency.store.
*/

exports.MemoryStore = class UploadMemoryStore {

    constructor() {

        this._records = new Map();
    }

    get(key) {

        return this._records.get(key) ?? null;
    }

    set(key, record) {

        this._records.set(key, record);
    }

    delete(key) {

        return this._records.delete(key);
    }

    clear() {

        this._records.clear();
    }

    size() {

        return this._records.size;
    }
};


/*
    State machine for idempotent upload submissions.

    pending    - an operation is in flight (or its owner died; stale claims are recoverable)
    confirmed  - the operation completed successfully and its outcome is replayable
    cancelled  - the client actively cancelled; the stable cancellation outcome is retained
                 for the TTL so duplicates are distinguishable, after which the key is free
*/

exports.Registry = class UploadRegistry {

    constructor(options = {}) {

        this.store = options.store ?? new exports.MemoryStore();
        this.ttl = options.ttl ?? internals.registryTtl;
        this.pendingTimeout = options.pendingTimeout ?? internals.pendingTimeout;
    }

    async get(key) {

        const record = await this.store.get(key);
        if (!record) {
            return null;
        }

        if (record.expiresAt && record.expiresAt <= Date.now()) {
            await this.store.delete(key);
            return null;
        }

        return record;
    }

    async claim(key, meta = {}) {

        const now = Date.now();
        const existing = await this.get(key);

        if (existing) {
            if (existing.state === 'confirmed') {
                return { status: 'replay', record: existing };
            }

            if (existing.state === 'cancelled') {
                return { status: 'cancelled', record: existing };
            }

            // pending
            const timeout = meta.pendingTimeout ?? this.pendingTimeout;
            if (existing.claimedAt && now - existing.claimedAt < timeout) {
                throw exports.submissionInProgress();
            }

            // Stale pending (owner crashed/disconnected without a terminal state) -> recover
        }

        const record = {
            state: 'pending',
            key,
            claimedAt: now,
            owner: meta.owner ?? null
        };

        await this.store.set(key, record);
        return { status: 'claimed', record };
    }

    async confirm(key, outcome, options = {}) {

        const now = Date.now();
        const ttl = options.ttl ?? this.ttl;
        const record = {
            state: 'confirmed',
            key,
            confirmedAt: now,
            expiresAt: now + ttl,
            outcome
        };

        await this.store.set(key, record);
        return record;
    }

    async cancel(key, descriptor = null, options = {}) {

        const existing = await this.get(key);
        if (!existing || existing.state !== 'pending') {
            return existing;
        }

        const now = Date.now();
        const ttl = options.ttl ?? this.ttl;
        const record = {
            state: 'cancelled',
            key,
            cancelledAt: now,
            expiresAt: now + ttl,
            error: descriptor
        };

        await this.store.set(key, record);
        return record;
    }

    async release(key) {

        await this.store.delete(key);
    }
};


/*
    Convenience factory for tests and plugin authors.
*/

exports.createRegistry = function (options) {

    return new exports.Registry(options);
};
