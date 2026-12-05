'use strict';

const Net = require('net');

const Boom = require('@hapi/boom');
const Code = require('@hapi/code');
const Hapi = require('..');
const Hoek = require('@hapi/hoek');
const Joi = require('joi');
const Lab = require('@hapi/lab');

const Upload = Hapi.Upload;


const { describe, it } = exports.lab = Lab.script();
const expect = Code.expect;


const internals = {};


internals.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


internals.rawRequest = function (port, raw, options = {}) {

    return new Promise((resolve) => {

        const socket = Net.connect(port, '127.0.0.1');
        let buffer = '';
        let settled = false;

        const finish = (value) => {

            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            resolve(value);
        };

        const timer = setTimeout(() => {

            socket.destroy();
            finish({ timeout: true, raw: buffer });
        }, options.timeout || 5000);

        socket.on('connect', () => {

            socket.write(raw);
            if (options.end !== false) {
                socket.end();
            }
        });

        socket.on('data', (chunk) => {

            buffer += chunk.toString();
        });

        socket.on('close', () => finish({ raw: buffer }));
        socket.on('error', (err) => finish({ error: err, raw: buffer }));
    });
};


internals.parseRaw = function (text) {

    const separator = text.indexOf('\r\n\r\n');
    const head = separator === -1 ? text : text.slice(0, separator);
    const body = separator === -1 ? '' : text.slice(separator + 4);
    const lines = head.split('\r\n');
    const statusLine = lines.shift() || '';
    const statusCode = Number((statusLine.split(' ')[1] || '0'));
    const headers = {};

    for (const line of lines) {
        const index = line.indexOf(':');
        if (index > 0) {
            headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
        }
    }

    let json = null;
    try {
        json = JSON.parse(body);
    }
    catch {
        json = null;
    }

    return { statusCode, headers, body, json };
};


internals.dupContentTypeRaw = function (path, body = '{"n":1}') {

    const payload = Buffer.from(body);

    return [
        `POST ${path} HTTP/1.1`,
        'Host: localhost',
        `Content-Length: ${payload.length}`,
        'Content-Type: application/json',
        'Content-Type: application/json',
        'Connection: close',
        '',
        body
    ].join('\r\n');
};


describe('Upload', () => {

    describe('stable errors', () => {

        it('exposes stable error codes', () => {

            expect(Upload.codes.TOO_LARGE).to.equal('UPLOAD_TOO_LARGE');
            expect(Upload.codes.CONTENT_TYPE_DUPLICATE).to.equal('UPLOAD_CONTENT_TYPE_DUPLICATE');
            expect(Upload.codes.PAYLOAD_TRUNCATED).to.equal('UPLOAD_PAYLOAD_TRUNCATED');
            expect(Upload.codes.PAYLOAD_CANCELLED).to.equal('UPLOAD_PAYLOAD_CANCELLED');
            expect(Upload.codes.SUBMISSION_IN_PROGRESS).to.equal('UPLOAD_SUBMISSION_IN_PROGRESS');
        });

        it('builds stable coded errors without request content', () => {

            const tooLarge = Upload.tooLarge(12);
            expect(tooLarge.output.statusCode).to.equal(413);
            expect(tooLarge.output.payload.code).to.equal('UPLOAD_TOO_LARGE');
            expect(tooLarge.output.payload.message).to.equal('Payload content length greater than maximum allowed: 12');

            const duplicate = Upload.duplicateContentType();
            expect(duplicate.output.statusCode).to.equal(400);
            expect(duplicate.output.payload.code).to.equal('UPLOAD_CONTENT_TYPE_DUPLICATE');
            expect(duplicate.output.payload.message).to.equal('Multiple Content-Type headers are not allowed');

            const invalid = Upload.invalidContentType('bad');
            expect(invalid.output.statusCode).to.equal(400);
            expect(invalid.output.payload.code).to.equal('UPLOAD_CONTENT_TYPE_INVALID');
            expect(invalid.output.payload.message).to.equal('bad');

            const unsupported = Upload.unsupportedMediaType('application/secret; token=SENSITIVE');
            expect(unsupported.output.statusCode).to.equal(415);
            expect(unsupported.output.payload.code).to.equal('UPLOAD_MEDIA_TYPE_UNSUPPORTED');
            expect(unsupported.output.payload.message).to.equal('Unsupported Media Type');
            expect(JSON.stringify(unsupported.output.payload)).to.not.include('SENSITIVE');

            const truncated = Upload.truncated();
            expect(truncated.output.statusCode).to.equal(400);
            expect(truncated.output.payload.code).to.equal('UPLOAD_PAYLOAD_TRUNCATED');

            const cancelled = Upload.cancelled(499);
            expect(cancelled.output.statusCode).to.equal(499);
            expect(cancelled.output.payload.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');

            const inProgress = Upload.submissionInProgress();
            expect(inProgress.output.statusCode).to.equal(409);
            expect(inProgress.output.payload.code).to.equal('UPLOAD_SUBMISSION_IN_PROGRESS');
        });

        it('sanitizes raw payload attached to errors', () => {

            const err = new Error('parse failed');
            err.raw = '{"secret":"RAW_SECRET_MARKER"}';
            Upload.sanitize(err);
            expect(err.raw).to.equal(undefined);
        });

        it('classifies truncation and cancellation failures', () => {

            const request = {
                headers: { 'content-length': '100' },
                raw: { req: { aborted: false } },
                route: { settings: { response: { disconnectStatusCode: 499 } } }
            };

            const truncated = Upload.classifyFailure(new Error('Unexpected end of JSON input'), request, {
                state: { bytes: 5, aborted: false, reset: false }
            });
            expect(truncated.isBoom).to.be.true();
            expect(truncated.output.payload.code).to.equal('UPLOAD_PAYLOAD_TRUNCATED');

            const lengthShort = Upload.classifyFailure(new Error('stream ended'), request, {
                state: { bytes: 5, aborted: false, reset: false }
            });
            expect(lengthShort.output.payload.code).to.equal('UPLOAD_PAYLOAD_TRUNCATED');

            const reset = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
            const cancelled = Upload.classifyFailure(reset, request, {
                state: { bytes: 5, aborted: false, reset: false }
            });
            expect(cancelled.output.payload.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');
            expect(cancelled.output.statusCode).to.equal(499);

            const abortedState = Upload.classifyFailure(new Error('aborted'), request, {
                state: { bytes: 5, aborted: true, reset: false }
            });
            expect(abortedState.output.payload.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');

            const boom = Boom.badRequest('already stable');
            expect(Upload.classifyFailure(boom, request, null)).to.equal(boom);
        });

        it('exposes the registry factory and falls back to the shared reader without a policy', async () => {

            expect(Upload.createRegistry()).to.be.instanceOf(Upload.Registry);

            const original = Upload.readPayload;
            Upload.readPayload = () => 'fallback';
            try {
                const result = await Upload.ingest({ _route: {} });
                expect(result).to.equal('fallback');
            }
            finally {
                Upload.readPayload = original;
            }
        });
    });

    describe('staged chain', () => {

        it('validates the complete JSON payload before invoking the handler', async () => {

            let calls = 0;
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/upload',
                options: {
                    upload: {
                        schema: Joi.object({
                            name: Joi.string().required(),
                            age: Joi.number().integer().min(0)
                        })
                    },
                    handler: (request) => {

                        ++calls;
                        return { name: request.payload.name, age: request.payload.age, mime: request.mime };
                    }
                }
            });

            await server.start();

            try {
                const res = await server.inject({
                    method: 'POST',
                    url: '/upload',
                    payload: { name: 'alice', age: 30 },
                    headers: { 'content-type': 'application/json' }
                });

                expect(res.statusCode).to.equal(200);
                expect(res.result).to.equal({ name: 'alice', age: 30, mime: 'application/json' });
                expect(calls).to.equal(1);

                const bad = await server.inject({
                    method: 'POST',
                    url: '/upload',
                    payload: { age: -1 },
                    headers: { 'content-type': 'application/json' }
                });

                expect(bad.statusCode).to.equal(400);
                expect(bad.result.message).to.equal('Invalid request payload input');
                expect(calls).to.equal(1);
            }
            finally {
                await server.stop();
            }
        });

        it('accepts urlencoded forms', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/form',
                options: {
                    upload: {
                        allow: ['application/x-www-form-urlencoded'],
                        schema: Joi.object({ name: Joi.string().required(), role: Joi.string() })
                    },
                    handler: (request) => request.payload
                }
            });

            await server.start();

            try {
                const res = await server.inject({
                    method: 'POST',
                    url: '/form',
                    payload: 'name=ada&role=admin',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' }
                });

                expect(res.statusCode).to.equal(200);
                expect(res.result.name).to.equal('ada');
                expect(res.result.role).to.equal('admin');
            }
            finally {
                await server.stop();
            }
        });

        it('keeps empty body behavior compatible', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/empty-schema',
                options: {
                    upload: { schema: Joi.object().allow(null) },
                    handler: (request) => request.payload
                }
            });
            server.route({
                method: 'POST',
                path: '/empty-plain',
                options: {
                    upload: true,
                    handler: (request) => request.payload
                }
            });

            await server.start();

            try {
                const withSchema = await server.inject({
                    method: 'POST',
                    url: '/empty-schema',
                    payload: '',
                    headers: { 'content-type': 'application/json' }
                });
                expect(withSchema.statusCode).to.equal(204);
                expect(withSchema.result).to.equal(null);

                const plain = await server.inject({
                    method: 'POST',
                    url: '/empty-plain',
                    payload: '',
                    headers: { 'content-type': 'application/json' }
                });
                expect(plain.statusCode).to.equal(204);
                expect(plain.result).to.equal(null);
            }
            finally {
                await server.stop();
            }
        });

        it('uses the server-configured validator and standard validate.payload', async () => {

            const server = Hapi.server();
            server.validator(Joi);
            server.route({
                method: 'POST',
                path: '/validator',
                options: {
                    upload: true,
                    validate: { payload: Joi.object({ n: Joi.number().required() }) },
                    handler: (request) => ({ n: request.payload.n })
                }
            });

            await server.start();

            try {
                const ok = await server.inject({ method: 'POST', url: '/validator', payload: { n: 1 } });
                expect(ok.statusCode).to.equal(200);
                expect(ok.result).to.equal({ n: 1 });

                const bad = await server.inject({ method: 'POST', url: '/validator', payload: { n: 'x' } });
                expect(bad.statusCode).to.equal(400);
            }
            finally {
                await server.stop();
            }
        });

        it('keeps onPreHandler and pre prerequisites ordered after validation', async () => {

            const order = [];
            const server = Hapi.server();

            server.ext('onPreHandler', (request, h) => {

                order.push('preHandler');
                expect(request.payload.name).to.equal('grace');
                return h.continue;
            });

            server.route({
                method: 'POST',
                path: '/order',
                options: {
                    upload: { schema: Joi.object({ name: Joi.string().required() }) },
                    pre: [{
                        method: (request) => {

                            order.push('pre');
                            return request.payload.name;
                        },
                        assign: 'who'
                    }],
                    handler: (request) => {

                        order.push('handler');
                        expect(request.pre.who).to.equal('grace');
                        return { who: request.pre.who };
                    }
                }
            });

            await server.start();

            try {
                const res = await server.inject({ method: 'POST', url: '/order', payload: { name: 'grace' } });
                expect(res.statusCode).to.equal(200);
                expect(res.result).to.equal({ who: 'grace' });
                expect(order).to.equal(['preHandler', 'pre', 'handler']);
            }
            finally {
                await server.stop();
            }
        });

        it('enforces the size limit at read stage with a stable coded error and releases the stream', async () => {

            let handlerCalled = false;
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/large',
                options: {
                    upload: { maxBytes: 16 },
                    handler: () => {

                        handlerCalled = true;
                        return 'ok';
                    }
                }
            });

            await server.start();

            try {
                const secret = 'SUPERSECRET-MARKER-9f8e7d';
                const res = await server.inject({
                    method: 'POST',
                    url: '/large',
                    payload: { note: secret, padding: 'x'.repeat(40) },
                    headers: { 'content-type': 'application/json' }
                });

                expect(res.statusCode).to.equal(413);
                expect(res.result.code).to.equal('UPLOAD_TOO_LARGE');
                expect(res.result.message).to.equal('Payload content length greater than maximum allowed: 16');
                expect(res.payload).to.not.include(secret);
                expect(handlerCalled).to.be.false();
                expect(res.request._isPayloadPending).to.equal(false);

                // Server remains usable after the released stream
                const ok = await server.inject({ method: 'POST', url: '/large', payload: '{}', headers: { 'content-type': 'application/json' } });
                expect(ok.statusCode).to.equal(200);
            }
            finally {
                await server.stop();
            }
        });

        it('rejects duplicate Content-Type headers on upload and legacy routes via raw sockets', async () => {

            const server = Hapi.server();
            server.route({ method: 'POST', path: '/dup-upload', options: { upload: true, handler: () => 'ok' } });
            server.route({ method: 'POST', path: '/dup-legacy', handler: () => 'ok' });

            await server.start();

            try {
                for (const path of ['/dup-upload', '/dup-legacy']) {
                    const result = await internals.rawRequest(server.info.port, internals.dupContentTypeRaw(path));
                    expect(result.error).to.not.exist();
                    const parsed = internals.parseRaw(result.raw);
                    expect(parsed.statusCode).to.equal(400);
                    expect(parsed.json.code).to.equal('UPLOAD_CONTENT_TYPE_DUPLICATE');
                    expect(parsed.json.message).to.equal('Multiple Content-Type headers are not allowed');
                    expect(parsed.body).to.not.include('application/json, application/json');
                }

                // Inject-style array headers are also detected
                const injected = await server.inject({
                    method: 'POST',
                    url: '/dup-upload',
                    payload: '{}',
                    headers: { 'content-type': ['application/json', 'application/json'] }
                });
                expect(injected.statusCode).to.equal(400);
                expect(injected.result.code).to.equal('UPLOAD_CONTENT_TYPE_DUPLICATE');

                // Healthy after the failures
                const ok = await server.inject({ method: 'POST', url: '/dup-upload', payload: '{}' });
                expect(ok.statusCode).to.equal(200);
            }
            finally {
                await server.stop();
            }
        });

        it('rejects malformed and disallowed media types with stable coded errors', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/media',
                options: { upload: { allow: ['application/json'] }, handler: () => 'ok' }
            });

            await server.start();

            try {
                const malformed = await server.inject({
                    method: 'POST',
                    url: '/media',
                    payload: '{}',
                    headers: { 'content-type': 'not-a-media-type' }
                });
                expect(malformed.statusCode).to.equal(400);
                expect(malformed.result.code).to.equal('UPLOAD_CONTENT_TYPE_INVALID');

                const disallowed = await server.inject({
                    method: 'POST',
                    url: '/media',
                    payload: 'hello',
                    headers: { 'content-type': 'text/plain' }
                });
                expect(disallowed.statusCode).to.equal(415);
                expect(disallowed.result.code).to.equal('UPLOAD_MEDIA_TYPE_UNSUPPORTED');
                expect(disallowed.payload).to.not.include('text/plain');

                const allowed = await server.inject({
                    method: 'POST',
                    url: '/media',
                    payload: { ok: true },
                    headers: { 'content-type': 'application/json' }
                });
                expect(allowed.statusCode).to.equal(200);
            }
            finally {
                await server.stop();
            }
        });

        it('never echoes sensitive raw payload in parse or schema errors', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/sanitize',
                options: {
                    upload: { schema: Joi.object({ token: Joi.string().required() }) },
                    handler: () => 'ok'
                }
            });

            await server.start();

            try {
                const rawSecret = 'RAW_SECRET_MARKER_55aa';
                const truncatedJson = await server.inject({
                    method: 'POST',
                    url: '/sanitize',
                    payload: `{"note":"${rawSecret}"`,
                    headers: { 'content-type': 'application/json' }
                });
                expect(truncatedJson.statusCode).to.equal(400);
                expect(truncatedJson.payload).to.not.include(rawSecret);
                expect(truncatedJson.result.message).to.equal('Invalid request payload JSON format');
                expect(truncatedJson.request.response._error.raw).to.equal(undefined);

                const schemaSecret = 'SCHEMA_SECRET_MARKER_66bb';
                const schemaFail = await server.inject({
                    method: 'POST',
                    url: '/sanitize',
                    payload: { token: 'X', secret: schemaSecret },
                    headers: { 'content-type': 'application/json' }
                });
                expect(schemaFail.statusCode).to.equal(400);
                expect(schemaFail.payload).to.not.include(schemaSecret);
            }
            finally {
                await server.stop();
            }
        });

        it('produces a stable coded 499 for an active client cancellation', async () => {

            let handlerCalled = false;
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/cancel',
                options: {
                    upload: true,
                    handler: () => {

                        handlerCalled = true;
                        return 'ok';
                    }
                }
            });

            await server.start();

            const responsePromise = server.events.once('response');

            try {
                const socketResult = await new Promise((resolve) => {

                    const socket = Net.connect(server.info.port, '127.0.0.1');
                    let settled = false;
                    const done = (value) => {

                        if (!settled) {
                            settled = true;
                            clearTimeout(timer);
                            resolve(value);
                        }
                    };

                    const timer = setTimeout(() => {

                        socket.destroy();
                        done({ timeout: true });
                    }, 8000);

                    socket.on('connect', () => {

                        // Declare more body bytes than are sent, then abort mid-upload
                        socket.write(
                            'POST /cancel HTTP/1.1\r\n' +
                            'Host: localhost\r\n' +
                            'Content-Length: 100\r\n' +
                            'Content-Type: application/json\r\n' +
                            '\r\n' +
                            '{"partial":"'
                        );
                        setTimeout(() => socket.destroy(), 100);
                    });

                    socket.on('close', () => done({ closed: true }));
                    socket.on('error', Hoek.ignore);
                });

                expect(socketResult.timeout).to.not.be.true();

                const [request] = await responsePromise;
                expect(request.response.output.statusCode).to.equal(499);
                expect(request.response.output.payload.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');
                expect(handlerCalled).to.be.false();
            }
            finally {
                await server.stop({ timeout: 1000 });
            }
        });
    });

    describe('idempotent submissions', () => {

        it('replays the confirmed outcome and distinguishes first and replay responses', async () => {

            const registry = new Upload.Registry({ ttl: 60000 });
            let calls = 0;
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/idem',
                options: {
                    upload: {
                        schema: Joi.object({ n: Joi.number().required() }),
                        idempotency: { registry }
                    },
                    handler: async (request) => {

                        ++calls;
                        await internals.sleep(20);
                        return { echo: request.payload.n, call: calls };
                    }
                }
            });

            await server.start();

            try {
                const headers = { 'content-type': 'application/json', 'idempotency-key': 'key-1' };

                const first = await server.inject({ method: 'POST', url: '/idem', payload: { n: 42 }, headers });
                expect(first.statusCode).to.equal(200);
                expect(first.result).to.equal({ echo: 42, call: 1 });
                expect(first.headers['x-idempotency-replay']).to.equal('0');

                const repeat = await server.inject({ method: 'POST', url: '/idem', payload: { n: 999 }, headers });
                expect(repeat.statusCode).to.equal(200);
                expect(repeat.result).to.equal({ echo: 42, call: 1 });
                expect(repeat.headers['x-idempotency-replay']).to.equal('1');
                expect(calls).to.equal(1);

                const record = await registry.get('POST /idem#key-1');
                expect(record.state).to.equal('confirmed');
                expect(record.outcome.source).to.equal({ echo: 42, call: 1 });
            }
            finally {
                await server.stop();
            }
        });

        it('returns a stable 409 for a duplicate submitted while the first is in progress', async () => {

            const registry = new Upload.Registry({ ttl: 60000 });
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/idem-concurrent',
                options: {
                    upload: { idempotency: { registry } },
                    handler: async () => {

                        await internals.sleep(150);
                        return { ok: true };
                    }
                }
            });

            await server.start();

            try {
                const headers = { 'content-type': 'application/json', 'idempotency-key': 'busy' };
                const first = server.inject({ method: 'POST', url: '/idem-concurrent', payload: {}, headers });
                await internals.sleep(30);
                const second = await server.inject({ method: 'POST', url: '/idem-concurrent', payload: {}, headers });

                expect(second.statusCode).to.equal(409);
                expect(second.result.code).to.equal('UPLOAD_SUBMISSION_IN_PROGRESS');

                const firstRes = await first;
                expect(firstRes.statusCode).to.equal(200);

                // After confirmation the key replays instead of conflicting
                const replay = await server.inject({ method: 'POST', url: '/idem-concurrent', payload: {}, headers });
                expect(replay.statusCode).to.equal(200);
                expect(replay.headers['x-idempotency-replay']).to.equal('1');
            }
            finally {
                await server.stop();
            }
        });

        it('records active cancellation as a distinguishable outcome and recovers after release', async () => {

            const registry = new Upload.Registry({ ttl: 60000, pendingTimeout: 60000 });
            const server = Hapi.server();

            // Route driven by a real socket cancellation while the handler is in flight; shares
            // the registry with the echo route via the global idempotency scope.
            server.route({
                method: 'POST',
                path: '/cancel-op',
                options: {
                    upload: {
                        idempotency: { registry, scope: 'global' }
                    },
                    handler: async () => {

                        await internals.sleep(400);
                        return { ok: true };
                    }
                }
            });

            // Plain route used to observe the cancelled tombstone and the recovered retry over inject
            server.route({
                method: 'POST',
                path: '/cancel-echo',
                options: {
                    upload: { idempotency: { registry, scope: 'global' } },
                    handler: () => ({ recovered: true })
                }
            });

            await server.start();

            try {
                const body = '{}';
                await new Promise((resolve) => {

                    const socket = Net.connect(server.info.port, '127.0.0.1');
                    let settled = false;
                    const done = () => {

                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                    };

                    const timer = setTimeout(() => {

                        socket.destroy();
                        done();
                    }, 8000);

                    socket.on('connect', () => {

                        socket.write(
                            'POST /cancel-op HTTP/1.1\r\n' +
                            'Host: localhost\r\n' +
                            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
                            'Content-Type: application/json\r\n' +
                            'Idempotency-Key: cancel-key\r\n' +
                            '\r\n' +
                            body
                        );

                        // Full payload is accepted and the claim exists; cancel while the handler runs
                        setTimeout(() => socket.destroy(), 150);
                    });

                    socket.on('close', () => {

                        clearTimeout(timer);
                        done();
                    });
                    socket.on('error', Hoek.ignore);
                });

                let record = null;
                for (let i = 0; i < 50; ++i) {
                    record = await registry.get('cancel-key');
                    if (record && record.state === 'cancelled') {
                        break;
                    }

                    await internals.sleep(20);
                }

                expect(record).to.exist();
                expect(record.state).to.equal('cancelled');
                expect(record.error.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');

                const duplicate = await server.inject({
                    method: 'POST',
                    url: '/cancel-echo',
                    payload: {},
                    headers: { 'content-type': 'application/json', 'idempotency-key': 'cancel-key' }
                });
                expect(duplicate.statusCode).to.equal(499);
                expect(duplicate.result.code).to.equal('UPLOAD_PAYLOAD_CANCELLED');

                // Recoverable: releasing the terminal tombstone lets the key complete again
                await registry.release('cancel-key');
                const retry = await server.inject({
                    method: 'POST',
                    url: '/cancel-echo',
                    payload: {},
                    headers: { 'content-type': 'application/json', 'idempotency-key': 'cancel-key' }
                });
                expect(retry.statusCode).to.equal(200);
                expect(retry.result).to.equal({ recovered: true });
                expect(retry.headers['x-idempotency-replay']).to.equal('0');
            }
            finally {
                await server.stop({ timeout: 1000 });
            }
        });

        it('releases the claim when the handler fails so a retry can complete', async () => {

            const registry = new Upload.Registry({ ttl: 60000 });
            let calls = 0;
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/handler-fail',
                options: {
                    upload: { idempotency: { registry } },
                    handler: () => {

                        ++calls;
                        if (calls === 1) {
                            throw Boom.badRequest('handler rejected');
                        }

                        return { ok: true, calls };
                    }
                }
            });

            await server.start();

            try {
                const headers = { 'content-type': 'application/json', 'idempotency-key': 'fail-key' };

                const failed = await server.inject({ method: 'POST', url: '/handler-fail', payload: {}, headers });
                expect(failed.statusCode).to.equal(400);
                expect(await registry.get('POST /handler-fail#fail-key')).to.equal(null);

                const retried = await server.inject({ method: 'POST', url: '/handler-fail', payload: {}, headers });
                expect(retried.statusCode).to.equal(200);
                expect(retried.result).to.equal({ ok: true, calls: 2 });
                expect(retried.headers['x-idempotency-replay']).to.equal('0');
            }
            finally {
                await server.stop();
            }
        });

        it('supports a function key and a custom store', async () => {

            class CountingStore extends Upload.MemoryStore {

                constructor() {

                    super();
                    this.writes = 0;
                }

                set(key, record) {

                    ++this.writes;
                    return super.set(key, record);
                }
            }

            const store = new CountingStore();
            const registry = new Upload.Registry({ store, ttl: 60000 });
            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/custom-key',
                options: {
                    upload: {
                        idempotency: {
                            registry,
                            key: (request) => request.headers['x-request-id']
                        }
                    },
                    handler: () => ({ done: true })
                }
            });

            await server.start();

            try {
                const headers = { 'content-type': 'application/json', 'x-request-id': 'req-abc' };
                const first = await server.inject({ method: 'POST', url: '/custom-key', payload: {}, headers });
                expect(first.statusCode).to.equal(200);

                const repeat = await server.inject({ method: 'POST', url: '/custom-key', payload: {}, headers });
                expect(repeat.statusCode).to.equal(200);
                expect(repeat.headers['x-idempotency-replay']).to.equal('1');
                expect(store.size()).to.equal(1);
                expect(store.writes).to.be.at.least(1);
            }
            finally {
                await server.stop();
            }
        });

        it('uses the server-wide registry when idempotency is enabled without one', async () => {

            const server = Hapi.server();
            expect(server.uploads).to.be.instanceOf(Upload.Registry);
            server.route({
                method: 'POST',
                path: '/default-registry',
                options: {
                    upload: { idempotency: true },
                    handler: () => ({ ok: true })
                }
            });

            await server.start();

            try {
                const headers = { 'content-type': 'application/json', 'idempotency-key': 'shared' };
                const first = await server.inject({ method: 'POST', url: '/default-registry', payload: {}, headers });
                expect(first.statusCode).to.equal(200);

                const repeat = await server.inject({ method: 'POST', url: '/default-registry', payload: {}, headers });
                expect(repeat.statusCode).to.equal(200);
                expect(repeat.headers['x-idempotency-replay']).to.equal('1');
            }
            finally {
                await server.stop();
            }
        });

        it('implements the pending/confirmed/cancelled state machine with stale recovery and ttl', async () => {

            const registry = new Upload.Registry({ ttl: 60000, pendingTimeout: 1000 });

            const claimed = await registry.claim('k1');
            expect(claimed.status).to.equal('claimed');

            await registry.confirm('k1', { value: 1 });
            const replay = await registry.claim('k1');
            expect(replay.status).to.equal('replay');
            expect(replay.record.outcome.value).to.equal(1);

            await registry.release('k1');
            expect((await registry.claim('k1')).status).to.equal('claimed');

            await registry.cancel('k1', { code: 'CANCELLED' });
            const cancelled = await registry.claim('k1');
            expect(cancelled.status).to.equal('cancelled');
            expect(cancelled.record.error.code).to.equal('CANCELLED');

            // Stale pending claims are recoverable
            const stale = new Upload.Registry({ ttl: 60000, pendingTimeout: 10 });
            await stale.claim('p');
            await internals.sleep(25);
            expect((await stale.claim('p')).status).to.equal('claimed');

            // Expired confirmed records are treated as absent
            const ephemeral = new Upload.Registry({ ttl: 15 });
            await ephemeral.confirm('t', { ok: true });
            await internals.sleep(30);
            expect(await ephemeral.get('t')).to.equal(null);
        });
    });

    describe('backward compatibility', () => {

        it('leaves legacy routes without the upload option on the original error contract', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/legacy-limit',
                options: { handler: () => null, payload: { maxBytes: 10 } }
            });
            server.route({
                method: 'POST',
                path: '/legacy-validate',
                options: {
                    validate: { payload: Joi.object({ a: Joi.number().required() }) },
                    handler: (request) => request.payload
                }
            });

            await server.start();

            try {
                const payload = '{"x":"1","y":"2","z":"3"}';
                const tooBig = await server.inject({
                    method: 'POST',
                    url: '/legacy-limit',
                    payload,
                    headers: { 'content-length': Buffer.byteLength(payload) }
                });
                expect(tooBig.statusCode).to.equal(413);
                expect(tooBig.payload).to.equal('{"statusCode":413,"error":"Request Entity Too Large","message":"Payload content length greater than maximum allowed: 10"}');
                expect(tooBig.result.code).to.equal(undefined);

                const invalid = await server.inject({ method: 'POST', url: '/legacy-validate', payload: { a: 'no' } });
                expect(invalid.statusCode).to.equal(400);
                expect(invalid.result.code).to.equal(undefined);

                const ok = await server.inject({ method: 'POST', url: '/legacy-validate', payload: { a: 1 } });
                expect(ok.statusCode).to.equal(200);
                expect(ok.result).to.equal({ a: 1 });
            }
            finally {
                await server.stop();
            }
        });

        it('inherits payload.allow and payload.maxBytes when the upload block omits them', async () => {

            const server = Hapi.server();
            server.route({
                method: 'POST',
                path: '/inherit',
                options: {
                    upload: true,
                    payload: { maxBytes: 20, allow: ['text/plain'] },
                    handler: (request) => request.payload
                }
            });

            await server.start();

            try {
                const disallowed = await server.inject({
                    method: 'POST',
                    url: '/inherit',
                    payload: '{"a":1}',
                    headers: { 'content-type': 'application/json' }
                });
                expect(disallowed.statusCode).to.equal(415);
                expect(disallowed.result.code).to.equal('UPLOAD_MEDIA_TYPE_UNSUPPORTED');

                const tooBig = await server.inject({
                    method: 'POST',
                    url: '/inherit',
                    payload: 'x'.repeat(40),
                    headers: { 'content-type': 'text/plain' }
                });
                expect(tooBig.statusCode).to.equal(413);
                expect(tooBig.result.code).to.equal('UPLOAD_TOO_LARGE');

                const ok = await server.inject({
                    method: 'POST',
                    url: '/inherit',
                    payload: 'hello',
                    headers: { 'content-type': 'text/plain' }
                });
                expect(ok.statusCode).to.equal(200);
                expect(ok.result).to.equal('hello');
            }
            finally {
                await server.stop();
            }
        });

        it('still serves ordinary JSON requests through the shared reader', async () => {

            const server = Hapi.server();
            server.route({ method: 'POST', path: '/echo', handler: (request) => request.payload });

            await server.start();

            try {
                const res = await server.inject({ method: 'POST', url: '/echo', payload: { hello: 'world' } });
                expect(res.statusCode).to.equal(200);
                expect(res.result).to.equal({ hello: 'world' });
                expect(res.request.mime).to.equal('application/json');
            }
            finally {
                await server.stop();
            }
        });
    });
});
