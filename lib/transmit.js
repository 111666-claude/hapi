'use strict';

const Http = require('http');

const Ammo = require('@hapi/ammo');
const Boom = require('@hapi/boom');
const Bounce = require('@hapi/bounce');
const Hoek = require('@hapi/hoek');
const Teamwork = require('@hapi/teamwork');

const Config = require('./config');


const internals = {};


exports.send = async function (request) {

    const response = request.response;

    try {
        if (response.isBoom) {
            await internals.fail(request, response);
            return;
        }

        await internals.marshal(response);
        await internals.transmit(response);
    }
    catch (err) {
        Bounce.rethrow(err, 'system');
        request._setResponse(err);

        try {
            await internals.fail(request, err);
        }
        catch (err) {
            Bounce.rethrow(err, 'system');
            request._setResponse(err);
            request._log(['response', 'error'], err);
            request.raw.res.destroy();                                  // Cannot send any response
        }
    }
};


internals.marshal = async function (response) {

    for (const func of response.request._route._marshalCycle) {
        await func(response);
    }
};


internals.fail = async function (request, boom) {

    const response = internals.error(request, boom);
    request.response = response;                                // Not using request._setResponse() to avoid double log

    try {
        await internals.marshal(response);
    }
    catch (err) {
        Bounce.rethrow(err, 'system');

        // Failed to marshal an error - replace with minimal representation of original error

        const minimal = {
            statusCode: response.statusCode,
            error: Http.STATUS_CODES[response.statusCode],
            message: boom.message
        };

        response._payload = new request._core.Response.Payload(JSON.stringify(minimal), {});
    }

    return internals.transmit(response);
};


internals.error = function (request, boom) {

    const error = boom.output;
    const response = new request._core.Response(error.payload, request, { error: boom });
    response.code(error.statusCode);
    response.headers = Hoek.clone(error.headers);               // Prevent source from being modified
    return response;
};


/*
 * Transmission is split into three stages, separated by the first byte on the wire:
 *
 * 1. internals.prepare() - representation selection. Resolves the content length strategy,
 *    compression encoding, range transform and the connection handling. No socket state changes
 *    and no encoder creation happens here, so any failure can still be replaced by a safe error
 *    response without sending contradictory headers or a body.
 *
 * 2. internals.commit() - compression preparation and header submission. The encoder (if any) is
 *    created and attached, then the response head is written exactly once. Once writeHead() returns
 *    the response is committed: failures from this point on can no longer change the status line or
 *    headers and only terminate the transfer.
 *
 * 3. internals.pipe() - transfer commitment and delivery. Streams the finalized pipeline to the
 *    socket and reports a single categorized outcome: 'success', 'error' or 'aborted'. Every
 *    listener registered for the transfer is removed when it settles.
 */

internals.transmit = function (response) {

    const request = response.request;

    // Stage 1: select representation (encoding, length strategy, range)

    const plan = internals.prepare(response);

    // Stage 2: prepare compression and submit the response head (commit point)

    const stream = internals.commit(response, plan);

    // Stage 3: transfer the committed pipeline

    return internals.pipe(request, stream);
};


internals.prepare = function (response) {

    const request = response.request;
    const length = internals.length(response);

    // Pipes

    const encoding = request._core.compression.encoding(response, length);
    const ranger = encoding ? null : internals.range(response, length);
    const compressor = internals.encoder(response, encoding);

    // Negotiate the entity tag for the selected representation before the head is committed.
    // This covers automatic compression, a manually set content-encoding and 304 responses.

    const originalEtag = response.headers.etag;
    internals.entityTag(response, encoding);

    // Connection: close

    const isInjection = request.isInjected;
    if (!(isInjection || request._core.started) ||
        request._isPayloadPending && !request.raw.req._readableState.ended) {

        response._header('connection', 'close');
    }

    return { encoding, compressor, ranger, isInjection, originalEtag };
};


internals.commit = function (response, plan) {

    const request = response.request;
    const { compressor, ranger, isInjection } = plan;

    // Instantiate and attach the compressor before any byte is committed. A failure here is
    // pre-commit, so the response is sent uncompressed (identity) instead of failing the request:
    // the negotiated encoding has not been put on the wire yet and the original content-length is
    // restored as the length strategy for the identity body.

    let transform = null;
    if (compressor) {
        try {
            transform = internals.compression(response, plan.encoding);
        }
        catch (err) {
            Bounce.rethrow(err, 'system');
            internals.compressionFallback(response, plan, err);
        }
    }

    // Submit the response head - the commit point. writeHead() throws before mutating the socket
    // when a header is invalid, leaving the response uncommitted and the error safely retryable.

    internals.writeHead(response);

    // Injection

    if (isInjection) {
        request.raw.res[Config.symbol] = { request };

        if (response.variety === 'plain') {
            request.raw.res[Config.symbol].result = response._isPayloadSupported() ? response.source : null;
        }
    }

    // Finalize response stream

    return internals.chain([response._payload, response._tap(), transform, ranger]);
};


internals.compressionFallback = function (response, plan, err) {

    const request = response.request;

    request._log(['response', 'compression', 'error'], err);

    // Revert every representation decision made for the failed encoding so the identity response
    // carries a single, coherent set of headers.

    plan.encoding = null;
    plan.compressor = null;

    delete response.headers['content-encoding'];

    if (typeof response._payload.size === 'function') {
        response._header('content-length', response._payload.size(), { override: false });
    }

    // Revert an encoding-suffixed entity tag back to the identity entity tag

    response.headers.etag = plan.originalEtag;
};


internals.length = function (response) {

    const request = response.request;

    const header = response.headers['content-length'];
    if (header === undefined) {
        return null;
    }

    let length = header;
    if (typeof length === 'string') {
        length = parseInt(header, 10);
        if (!isFinite(length)) {
            delete response.headers['content-length'];
            return null;
        }
    }

    // Empty response

    if (length === 0 &&
        !response._statusCode &&
        response.statusCode === 200 &&
        request.route.settings.response.emptyStatusCode !== 200) {

        response.code(204);
        delete response.headers['content-length'];
    }

    return length;
};


internals.range = function (response, length) {

    const request = response.request;

    if (!length ||
        !request.route.settings.response.ranges ||
        request.method !== 'get' ||
        response.statusCode !== 200) {

        return null;
    }

    response._header('accept-ranges', 'bytes');

    if (!request.headers.range) {
        return null;
    }

    // Check If-Range

    if (request.headers['if-range'] &&
        request.headers['if-range'] !== response.headers.etag) {            // Ignoring last-modified date (weak)

        return null;
    }

    // Parse header

    const ranges = Ammo.header(request.headers.range, length);
    if (!ranges) {
        const error = Boom.rangeNotSatisfiable();
        error.output.headers['content-range'] = 'bytes */' + length;
        throw error;
    }

    // Prepare transform

    if (ranges.length !== 1) {                                              // Ignore requests for multiple ranges
        return null;
    }

    const range = ranges[0];
    response.code(206);
    response.bytes(range.to - range.from + 1);
    response._header('content-range', 'bytes ' + range.from + '-' + range.to + '/' + length);

    return new Ammo.Clip(range);
};


internals.encoder = function (response, encoding) {

    // Resolve whether a compressor is needed without creating it. This keeps encoder construction
    // (which may throw) out of representation selection and out of HEAD/204/304 responses.

    if (!encoding ||
        response.statusCode === 206 ||
        !response._isPayloadSupported()) {

        return null;
    }

    return encoding;
};


internals.entityTag = function (response, encoding) {

    // Vary the entity tag for the negotiated representation. The encoding can be the one selected
    // by compression negotiation or a content-encoding set manually (including .compressed()).
    // HEAD responses carry no payload and never install a compressor, so the on-wire entity tag
    // stays the identity one to remain consistent with the absent content-encoding header. A 304
    // still carries the negotiated suffix because it describes the compressed representation.

    if (response.request.method === 'head') {
        return;
    }

    const header = response.headers['content-encoding'] || encoding;
    if (header &&
        response.headers.etag &&
        response.settings.varyEtag) {

        response.headers.etag = response.headers.etag.slice(0, -1) + '-' + header + '"';
    }
};


internals.compression = function (response, encoding) {

    const request = response.request;

    delete response.headers['content-length'];
    response._header('content-encoding', encoding);

    let transform;
    try {
        transform = request._core.compression.encoder(request, encoding);
    }
    catch (err) {
        Bounce.rethrow(err, 'system');

        // Pre-commit failure: tag the encoding so the caller can revert the negotiated headers and
        // fall back to an identity response. Nothing has been written to the socket yet.

        const boom = Boom.boomify(err);
        boom.data = Object.assign(boom.data || {}, { encoding });
        throw boom;
    }

    if (response.variety === 'stream' &&
        typeof response._payload.setCompressor === 'function') {

        response._payload.setCompressor(transform);
    }

    return transform;
};


internals.pipe = function (request, stream) {

    const team = new Teamwork.Team();

    // Write payload

    const env = { stream, request, team, cleanup: null };

    if (request._closed) {

        // The request has already been aborted - no need to wait or attempt to write.

        internals.end(env, 'aborted');
        return team.work;
    }

    // Register every transfer listener once and remove all of them when the transfer settles so
    // repeated requests on the same socket cannot accumulate listeners.

    const listeners = internals.attach(env);
    env.cleanup = () => internals.detach(request, stream, listeners);

    if (stream.writeToStream) {
        stream.writeToStream(request.raw.res);
    }
    else {
        stream.pipe(request.raw.res);
    }

    return team.work;
};


internals.attach = function (env) {

    const { request, stream } = env;

    const handlers = {
        aborted: internals.end.bind(null, env, 'aborted'),
        resClose: internals.end.bind(null, env, 'close'),
        resError: internals.end.bind(null, env, null),
        finish: internals.end.bind(null, env, null),
        streamError: internals.end.bind(null, env, null),
        streamClose: internals.end.bind(null, env, 'aborted')
    };

    request.raw.req.on('aborted', handlers.aborted);

    request.raw.res.on('close', handlers.resClose);
    request.raw.res.on('error', handlers.resError);
    request.raw.res.on('finish', handlers.finish);

    if (!stream.writeToStream) {
        stream.on('error', handlers.streamError);
        stream.on('close', handlers.streamClose);
    }

    return handlers;
};


internals.detach = function (request, stream, handlers) {

    request.raw.req.removeListener('aborted', handlers.aborted);

    request.raw.res.removeListener('close', handlers.resClose);
    request.raw.res.removeListener('error', handlers.resError);
    request.raw.res.removeListener('finish', handlers.finish);

    if (!stream.writeToStream) {
        stream.removeListener('error', handlers.streamError);
        stream.removeListener('close', handlers.streamClose);
    }
};


internals.end = function (env, event, err) {

    const { request, stream, team, cleanup } = env;

    Hoek.assert(team, 'Transfer already settled');

    env.team = null;

    if (cleanup) {
        cleanup();
    }

    if (request.raw.res.writableEnded) {
        request.info.responded = Date.now();

        team.attend();
        return;
    }

    if (err) {
        request.raw.res.destroy();
        request._core.Response.drain(stream);
    }

    // Update reported response to reflect the error condition

    const origResponse = request.response;
    const error = err ? Boom.boomify(err) :
        new Boom.Boom(`Request ${event}`, { statusCode: request.route.settings.response.disconnectStatusCode, data: origResponse });

    request._setResponse(error);

    // Make inject throw a disconnect error

    if (request.raw.res[Config.symbol]) {
        request.raw.res[Config.symbol].error = event ? error :
            new Boom.Boom(`Response error`, { statusCode: request.route.settings.response.disconnectStatusCode, data: origResponse });
    }

    if (event) {
        request._log(['response', 'error', event]);
    }
    else {
        request._log(['response', 'error'], err);
    }

    request.raw.res.end();                                          // Triggers injection promise resolve
    team.attend();
};


internals.writeHead = function (response) {

    const res = response.request.raw.res;
    const headers = Object.keys(response.headers);
    let i = 0;

    try {
        for (; i < headers.length; ++i) {
            const header = headers[i];
            const value = response.headers[header];
            if (value !== undefined) {
                res.setHeader(header, value);
            }
        }
    }
    catch (err) {
        for (--i; i >= 0; --i) {
            res.removeHeader(headers[i]);       // Undo headers
        }

        throw Boom.boomify(err);
    }

    if (response.settings.message) {
        res.statusMessage = response.settings.message;
    }

    try {
        res.writeHead(response.statusCode);
    }
    catch (err) {
        res.statusMessage = undefined;      // Undo message
        throw Boom.boomify(err);
    }
};


internals.chain = function (sources) {

    let from = sources[0];
    for (let i = 1; i < sources.length; ++i) {
        const to = sources[i];
        if (to) {
            from.on('close', internals.destroyPipe.bind(from, to));
            from.on('error', internals.errorPipe.bind(from, to));
            from = from.pipe(to);
        }
    }

    return from;
};


internals.destroyPipe = function (to) {

    if (!this.readableEnded && !this.errored) {
        to.destroy();
    }
};

internals.errorPipe = function (to, err) {

    to.emit('error', err);
};
