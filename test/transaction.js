'use strict';

const Events = require('events');
const Net = require('net');

const Code = require('@hapi/code');
const Hapi = require('..');
const Hoek = require('@hapi/hoek');
const Lab = require('@hapi/lab');

const TransactionModule = require('../lib/transaction');


const internals = {};


const { describe, it } = exports.lab = Lab.script();
const expect = Code.expect;

const Transaction = Hapi.Transaction;
const Status = Hapi.TransactionStatus;


internals.socket = function (server) {

    const socket = new Net.Socket();
    socket.on('error', Hoek.ignore);

    return new Promise((resolve) => socket.connect(server.info.port, '127.0.0.1', () => resolve(socket)));
};


describe('Transaction', () => {

    it('exposes the transaction class and statuses', () => {

        expect(Hapi.Transaction).to.equal(TransactionModule.Transaction);
        expect(Hapi.TransactionStatus).to.equal(TransactionModule.Status);
        expect(Status.COMMITTED).to.equal('committed');
        expect(Status.CANCELLED).to.equal('cancelled');
        expect(Status.ROLLED_BACK).to.equal('rolled-back');
    });

    it('reports pending state and default result/snapshot for a new transaction', () => {

        const tx = new Transaction();

        expect(tx.settled).to.equal(false);
        expect(tx.cancelled).to.equal(false);

        const result = tx.toResult();
        expect(result.status).to.equal(Status.PENDING);
        expect(result.duration).to.equal(null);
        expect(result.error).to.equal(null);

        const snapshot = tx.snapshot();
        expect(snapshot.status).to.equal(Status.PENDING);
        expect(snapshot.duration).to.equal(null);
        expect(snapshot.error).to.equal(null);
        expect(snapshot.steps).to.have.length(0);
    });

    it('commits staged steps in registration order with their results', async () => {

        const tx = new Transaction();
        const order = [];

        tx.step('a', () => {

            order.push('a-pre');
            return 1;
        }, (value) => order.push(`a-undo:${value}`));

        tx.step('b', () => {

            order.push('b-pre');
            return 2;
        }, () => order.push('b-undo'));

        const result = await tx.execute();

        expect(result.status).to.equal(Status.COMMITTED);
        expect(tx.status).to.equal(Status.COMMITTED);
        expect(tx.settled).to.equal(true);
        expect(order).to.equal(['a-pre', 'b-pre']);
        expect(tx.snapshot().status).to.equal(Status.COMMITTED);
        expect(result.duration).to.be.a.number();
    });

    it('rolls back completed steps in reverse order when a step fails', async () => {

        const order = [];
        const tx = new Transaction();

        tx.step('a', () => order.push('a'), () => order.push('undo-a'));

        tx.step('b', () => {

            order.push('b');
            throw new Error('step-b failed');
        }, () => order.push('undo-b'));

        tx.step('c', () => order.push('c'));

        const result = await tx.execute();

        expect(result.status).to.equal(Status.ROLLED_BACK);
        expect(tx.settled).to.equal(true);
        expect(result.error.message).to.equal('step-b failed');
        expect(order).to.equal(['a', 'b', 'undo-a']);
        expect(tx.rollbackErrors).to.have.length(0);
        expect(tx.snapshot().status).to.equal(Status.ROLLED_BACK);
    });

    it('compensates dynamic registrations made inside a failing step', async () => {

        const order = [];
        const tx = new Transaction();

        tx.step('a', () => order.push('a'), () => order.push('undo-a'));

        tx.step('b', () => {

            tx.record('b-side', () => order.push('undo-b-side'));
            throw new Error('step-b failed');
        });

        const result = await tx.execute();

        expect(result.status).to.equal(Status.ROLLED_BACK);
        expect(order).to.equal(['a', 'undo-b-side', 'undo-a']);
    });

    it('distinguishes active cancellation from failure and compensates', async () => {

        const order = [];
        const tx = new Transaction();

        tx.step('a', () => order.push('a'), () => order.push('undo-a'));
        tx.step('b', () => {

            tx.requestCancel(new Error('stop now'));
            order.push('b');
        }, () => order.push('undo-b'));

        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(result.cancelled).to.equal(true);
        expect(tx.cancelled).to.equal(true);
        expect(tx.settled).to.equal(true);
        expect(result.error.message).to.equal('stop now');
        expect(order).to.equal(['a', 'b', 'undo-b', 'undo-a']);
        expect(tx.snapshot().status).to.equal(Status.CANCELLED);
    });

    it('cancels before the first step when requested early', async () => {

        const tx = new Transaction();
        let ran = false;

        tx.step('a', () => {

            ran = true;
        });

        tx.requestCancel();
        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(ran).to.equal(false);
    });

    it('cancels through an AbortSignal', async () => {

        const ac = new AbortController();
        const tx = new Transaction(null, { signal: ac.signal });
        const cleaned = [];

        tx.record('resource', () => cleaned.push('released'));

        ac.abort();

        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(cleaned).to.equal(['released']);
    });

    it('handles an already aborted plain signal without a reason', async () => {

        const tx = new Transaction(null, { signal: { aborted: true } });
        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(result.error.message).to.contain('cancelled');
    });

    it('supports a minimal EventEmitter-like signal', async () => {

        const signal = new Events.EventEmitter();
        const tx = new Transaction(null, { signal });
        const cleaned = [];

        tx.record('resource', () => cleaned.push('released'));

        signal.emit('abort');

        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(cleaned).to.equal(['released']);
        expect(signal.listenerCount('abort')).to.equal(0);
    });

    it('ignores signals without an abort subscription interface', async () => {

        const tx = new Transaction(null, { signal: { aborted: false } });

        tx.step('a', () => 'ok');

        const result = await tx.execute();

        expect(result.status).to.equal(Status.COMMITTED);
        expect(result.result).to.equal(undefined);
    });

    it('ignores cancellation requests after settlement', async () => {

        const tx = new Transaction();
        await tx.run(() => 'done');

        expect(tx.requestCancel()).to.equal(Status.COMMITTED);
        expect(tx.status).to.equal(Status.COMMITTED);
    });

    it('marks the transaction failed when a compensator throws', async () => {

        const tx = new Transaction();

        tx.step('a', () => { }, () => {

            throw new Error('undo exploded');
        });

        tx.step('b', () => {

            throw new Error('prepare exploded');
        });

        const result = await tx.execute();

        expect(result.status).to.equal(Status.FAILED);
        expect(tx.settled).to.equal(true);
        expect(result.error.message).to.equal('prepare exploded');
        expect(result.rollbackErrors).to.have.length(1);
        expect(result.rollbackErrors[0].name).to.equal('a');
        expect(result.rollbackErrors[0].error.message).to.equal('undo exploded');

        const snapshot = tx.snapshot();
        expect(snapshot.status).to.equal(Status.FAILED);
        expect(snapshot.rollbackErrors[0].error).to.equal('undo exploded');
    });

    it('supports journal record() with run() and explicit rollback()', async () => {

        const released = [];
        const tx = new Transaction();

        tx.record('db', () => released.push('db'));
        tx.record('cache', () => released.push('cache'));

        const result = await tx.rollback(new Error('manual rollback'));

        expect(result.status).to.equal(Status.ROLLED_BACK);
        expect(released).to.equal(['cache', 'db']);

        // A second rollback replays the settled result instead of running again.

        const again = await tx.rollback();
        expect(again.status).to.equal(Status.ROLLED_BACK);
        expect(released).to.equal(['cache', 'db']);
    });

    it('defaults the rollback reason when none is provided', async () => {

        const tx = new Transaction();
        const result = await tx.rollback();

        expect(result.status).to.equal(Status.ROLLED_BACK);
        expect(result.error.message).to.contain('rolled back');
    });

    it('marks explicit rollback failed and records non-Error compensation failures', async () => {

        const tx = new Transaction();

        tx.record('broken', () => {

            throw { code: 'undo-bad' };
        });

        const result = await tx.rollback();

        expect(result.status).to.equal(Status.FAILED);
        expect(result.rollbackErrors[0].error.code).to.equal('undo-bad');
        expect(tx.snapshot().rollbackErrors[0].error).to.equal('[object Object]');
    });

    it('exposes the step context with cancellation and signal helpers', async () => {

        const tx = new Transaction();
        const seen = {};

        tx.step('ctx', (ctx) => {

            expect(ctx.id).to.be.a.string();
            expect(ctx.label).to.equal(tx.label);

            // Listener registered before cancellation is not invoked immediately.

            ctx.signal.addEventListener('abort', () => {

                seen.before = true;
            });

            ctx.cancel('context cancel');
            expect(ctx.signal.aborted).to.equal(true);

            // Listener registered after cancellation is invoked right away.

            ctx.signal.addEventListener('abort', () => {

                seen.after = true;
            });
        });

        const result = await tx.execute();

        expect(result.status).to.equal(Status.CANCELLED);
        expect(seen.before).to.equal(undefined);
        expect(seen.after).to.equal(true);
    });

    it('retains a message-less failure error in the snapshot', async () => {

        const tx = new Transaction();

        const result = await tx.run(() => {

            throw { code: 'operation-bad' };
        });

        expect(result.status).to.equal(Status.ROLLED_BACK);
        expect(result.error.code).to.equal('operation-bad');
        expect(tx.snapshot().error).to.equal('[object Object]');
    });

    it('validates its arguments', async () => {

        expect(() => new Transaction().record('', () => { })).to.throw(/non-empty name/);
        expect(() => new Transaction().record('x', null)).to.throw(/compensation.*must be a function/);
        expect(() => new Transaction().step('', () => { })).to.throw(/non-empty name/);
        expect(() => new Transaction().step('x', null)).to.throw(/prepare function/);
        expect(() => new Transaction().step('x', () => { }, null)).to.throw(/compensation must be a function/);

        const tx = new Transaction();
        tx.step('a', () => { });
        await tx.execute();

        await expect(tx.execute()).to.reject(/already been executed/);
        await expect(new Transaction().run(null)).to.reject(/operation function/);

        const committed = new Transaction();
        await committed.run(async () => { });
        await expect(committed.rollback()).to.reject(/Cannot roll back committed/);
    });
});


describe('Server transaction()', () => {

    it('tracks the transaction on the core and runs staged steps', async () => {

        const server = Hapi.server();
        const tx = server.transaction({ id: 'server-tx' });

        expect(tx).to.be.an.instanceof(Transaction);
        expect(server._core.transactions.has(tx)).to.equal(true);

        const order = [];
        tx.step('one', () => order.push(1), () => order.push('undo-1'));
        tx.step('two', () => order.push(2));

        const result = await tx.execute();

        expect(result.status).to.equal(Status.COMMITTED);
        expect(order).to.equal([1, 2]);

        await server.stop();
    });

    it('rollbackNodes returns zero when no extension node matches', () => {

        const server = Hapi.server();
        const ext = server._core.extensions.server.onPreStart;

        server.ext('onPreStart', () => { });

        expect(ext.nodes).to.have.length(1);
        expect(ext.rollbackNodes(() => false)).to.equal(0);
        expect(ext.nodes).to.have.length(1);

        return server.stop();
    });
});


describe('Server submit()', () => {

    it('commits an operation and returns a distinguishable result', async () => {

        const server = Hapi.server();
        let compensationRan = false;

        const result = await server.submit('key-1', (tx) => {

            tx.record('cleanup', () => {

                compensationRan = true;
            });

            return { value: 42 };
        });

        expect(result.status).to.equal('committed');
        expect(result.duplicate).to.equal(false);
        expect(result.result).to.equal({ value: 42 });
        expect(result.error).to.equal(null);
        expect(result.transaction).to.be.an.instanceof(Transaction);
        expect(compensationRan).to.equal(false);

        const snapshot = server.submission('key-1');
        expect(snapshot.status).to.equal('committed');
        expect(snapshot.key).to.equal('key-1');
        expect(snapshot.transaction).to.not.equal(null);
        expect(server.submission('missing')).to.equal(null);

        await server.stop();
    });

    it('uses the provided label while keeping the key as the transaction id', async () => {

        const server = Hapi.server();

        const result = await server.submit('label-key', () => 'ok', { label: 'custom-label' });

        expect(result.status).to.equal('committed');
        expect(result.transaction.id).to.equal('label-key');
        expect(result.transaction.label).to.equal('custom-label');

        await server.stop();
    });

    it('replays the settled outcome for a duplicate key without re-running', async () => {

        const server = Hapi.server();
        let calls = 0;

        const operation = () => {

            ++calls;
            return { n: calls };
        };

        const first = await server.submit('dup-key', operation);
        const second = await server.submit('dup-key', operation);

        expect(first.status).to.equal('committed');
        expect(first.result).to.equal({ n: 1 });
        expect(second.status).to.equal('duplicate');
        expect(second.duplicate).to.equal(true);
        expect(second.originalStatus).to.equal('committed');
        expect(second.result).to.equal({ n: 1 });
        expect(calls).to.equal(1);

        await server.stop();
    });

    it('coalesces concurrent submissions with the same key', async () => {

        const server = Hapi.server();
        let calls = 0;

        const operation = async () => {

            ++calls;
            await Hoek.wait(20);
            return 'once';
        };

        const [first, second] = await Promise.all([
            server.submit('concurrent-key', operation),
            server.submit('concurrent-key', operation)
        ]);

        expect(calls).to.equal(1);
        expect(first.status).to.equal('committed');
        expect(first.duplicate).to.equal(false);
        expect(second.status).to.equal('duplicate');
        expect(second.duplicate).to.equal(true);
        expect(second.result).to.equal('once');

        await server.stop();
    });

    it('cancels an operation via signal and runs its compensations', async () => {

        const server = Hapi.server();
        const ac = new AbortController();
        let released = false;

        const promise = server.submit('cancel-key', (tx) => {

            tx.record('release', () => {

                released = true;
            });

            return new Promise((resolve) => ac.signal.addEventListener('abort', resolve, { once: true }));
        }, { signal: ac.signal });

        await Hoek.wait(20);
        ac.abort();

        const result = await promise;

        expect(result.status).to.equal('cancelled');
        expect(result.duplicate).to.equal(false);
        expect(released).to.equal(true);
        expect(result.transaction.status).to.equal(Status.CANCELLED);

        await server.stop();
    });

    it('rolls back a failed operation and keeps confirmed state clean', async () => {

        const server = Hapi.server();
        let undone = false;

        server.method('stable.method', () => 'stable');

        const result = await server.submit('fail-key', (tx) => {

            tx.record('undo-side-effect', () => {

                undone = true;
            });

            throw new Error('submit failed');
        });

        expect(result.status).to.equal('rolled-back');
        expect(result.error.message).to.equal('submit failed');
        expect(undone).to.equal(true);

        // Confirmed state from before the submission is untouched.

        expect(typeof server.methods.stable.method).to.equal('function');
        const res = await server.inject('/');
        expect(res.statusCode).to.equal(404);

        // The failed key is recorded as recoverable and a new key can succeed.

        const snapshot = server.submission('fail-key');
        expect(snapshot.status).to.equal('rolled-back');

        const retry = await server.submit('fail-key-2', () => 'recovered');
        expect(retry.status).to.equal('committed');
        expect(retry.result).to.equal('recovered');

        await server.stop();
    });

    it('reports failed status when a submission compensation errors and replays as duplicate', async () => {

        const server = Hapi.server();

        const result = await server.submit('bad-undo-key', (tx) => {

            tx.record('broken-undo', () => {

                throw new Error('compensation broken');
            });

            throw new Error('operation broken');
        });

        expect(result.status).to.equal('failed');
        expect(result.rollbackErrors).to.have.length(1);
        expect(result.rollbackErrors[0].error.message).to.equal('compensation broken');

        // Duplicate submission replays the failed record as a distinguishable duplicate.

        const duplicate = await server.submit('bad-undo-key', () => 'never');
        expect(duplicate.status).to.equal('duplicate');
        expect(duplicate.originalStatus).to.equal('failed');

        await server.stop();
    });

    it('snapshots a running submission record without a transaction', async () => {

        const server = Hapi.server();

        expect(server.submission('nope')).to.equal(null);

        server._core.submissions.set('running-key', {
            key: 'running-key',
            status: 'running',
            createdAt: Date.now(),
            settledAt: null,
            tx: null,
            outcome: null,
            promise: null
        });

        const snapshot = server.submission('running-key');
        expect(snapshot.status).to.equal('running');
        expect(snapshot.duration).to.equal(null);
        expect(snapshot.transaction).to.equal(null);

        server._core.submissions.delete('running-key');

        await server.stop();
    });

    it('validates the key and operation', () => {

        const server = Hapi.server();

        expect(() => server.submit('', () => { })).to.throw(/non-empty string key/);
        expect(() => server.submit('k', null)).to.throw(/operation function/);

        return server.stop();
    });
});


describe('Transactional boot', () => {

    it('rolls back methods, cached segments, extensions, registrations and expose data when onPreStart fails, then recovers', async () => {

        const server = Hapi.server();

        server.method('shared.value', () => 'shared');

        const pluginA = {
            name: 'alpha',
            register: (srv) => {

                srv.method('alpha.count', () => 1);
                srv.method('alpha.cached', () => 'cached', { cache: { generateTimeout: 100 } });
                srv.expose('state', { ready: true });
                srv.ext('onPreStart', () => { });
            }
        };

        const pluginB = {
            name: 'beta',
            register: (srv) => {

                srv.method('beta.value', () => 2);
                srv.ext('onPreStart', () => {

                    throw new Error('boot failed');
                });
            }
        };

        await server.register([pluginA, pluginB]);

        expect(typeof server.methods.shared.value).to.equal('function');
        expect(typeof server.methods.alpha.count).to.equal('function');
        expect(server._core.caches.get('_default').segments['#alpha.cached']).to.equal(true);
        expect(server.plugins.alpha.state.ready).to.equal(true);

        await expect(server.initialize()).to.reject('boot failed');

        // Server is back to a clean, recoverable stopped phase.

        expect(server._core.phase).to.equal('stopped');
        expect(server._core.bootRollback).to.not.equal(null);
        expect(server._core.bootRollback.errors).to.have.length(0);
        expect(server._core.bootRollback.rolledBack).to.be.at.least(6);

        // Published methods (including nested parents and cached segments) are gone.

        expect(server.methods.shared).to.not.exist();
        expect(server.methods.alpha).to.not.exist();
        expect(server.methods.beta).to.not.exist();
        expect(server._core.caches.get('_default').segments['#alpha.cached']).to.not.exist();

        // Registration records and exposed plugin data are removed.

        expect(server._core.registrations.alpha).to.not.exist();
        expect(server._core.registrations.beta).to.not.exist();
        expect(server.plugins.alpha).to.not.exist();

        // The failed generation's server extensions are removed entirely.

        expect(server._core.extensions.server.onPreStart.nodes).to.equal(null);

        // Recover by registering a working plugin and starting normally.

        await server.register({
            name: 'recovered',
            register: (srv) => {

                srv.method('recovered.ok', () => 'yes');
                srv.route({ method: 'GET', path: '/', handler: () => 'recovered' });
            }
        });

        await server.start();

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(200);
        expect(res.payload).to.equal('recovered');
        expect(server.methods.recovered.ok()).to.equal('yes');

        const outcome = await server.stop({ timeout: 500 });
        expect(outcome.status).to.equal('stopped');
        expect(server._core.phase).to.equal('stopped');
    });

    it('restores overwritten expose values and removes buckets created by a failed boot', async () => {

        const server = Hapi.server();

        const plugin = {
            name: 'expose-plugin',
            register: (srv) => {

                srv.expose('one', 1);
                srv.expose('two', 2);
                srv.expose('one', 'overwritten');
                srv.expose({ nested: { a: 1 }, added: true });
                srv.ext('onPreStart', () => {

                    throw new Error('expose boot fail');
                });
            }
        };

        await server.register(plugin);

        expect(server.plugins['expose-plugin'].one).to.equal('overwritten');
        expect(server.plugins['expose-plugin'].added).to.equal(true);

        await expect(server.initialize()).to.reject('expose boot fail');

        expect(server._core.phase).to.equal('stopped');
        expect(server._core.bootRollback.errors).to.have.length(0);
        expect(server.plugins['expose-plugin']).to.not.exist();

        await server.stop().catch(Hoek.ignore);
    });

    it('rolls back an object-form expose that created the plugin bucket', async () => {

        const server = Hapi.server();

        const plugin = {
            name: 'object-expose',
            register: (srv) => {

                srv.expose({ alpha: 1, beta: { x: 2 } });
                srv.ext('onPreStart', () => {

                    throw new Error('object expose fail');
                });
            }
        };

        await server.register(plugin);

        expect(server.plugins['object-expose'].alpha).to.equal(1);
        expect(server.plugins['object-expose'].beta.x).to.equal(2);

        await expect(server.initialize()).to.reject('object expose fail');

        expect(server._core.phase).to.equal('stopped');
        expect(server._core.bootRollback.errors).to.have.length(0);
        expect(server.plugins['object-expose']).to.not.exist();

        await server.stop().catch(Hoek.ignore);
    });

    it('rolls back a failed multi-plugin registration batch atomically', async () => {

        const server = Hapi.server();

        const good = {
            name: 'batch-good',
            register: (srv) => srv.method('batch.good', () => 1)
        };

        const bad = {
            name: 'batch-bad',
            register: (srv) => {

                srv.method('batch.bad', () => 2);
                throw new Error('register boom');
            }
        };

        await expect(server.register([good, bad])).to.reject('register boom');

        expect(server.methods.batch).to.not.exist();
        expect(server._core.registrations['batch-good']).to.not.exist();
        expect(server._core.registrations['batch-bad']).to.not.exist();

        // The server remains usable after the aborted batch.

        await server.start();
        const res = await server.inject('/');
        expect(res.statusCode).to.equal(404);
        await server.stop();
    });

    it('records rollback compensation errors and keeps the invalid phase', async () => {

        const server = Hapi.server();

        server._core._journalAdd('bad-undo', () => {

            throw new Error('undo failed');
        });

        server.ext('onPreStart', () => {

            throw new Error('boot down');
        });

        await expect(server.initialize()).to.reject('boot down');

        expect(server._core.phase).to.equal('invalid');
        expect(server._core.bootRollback.errors).to.have.length(1);
        expect(server._core.bootRollback.errors[0].label).to.equal('bad-undo');
        expect(server._core.bootRollback.errors[0].error.message).to.equal('undo failed');

        await server.stop().catch(Hoek.ignore);
    });

    it('continues boot rollback when a cache stop fails', async () => {

        const server = Hapi.server({
            cache: {
                engine: {
                    start: () => { },
                    stop: () => {

                        throw new Error('cache stop boom');
                    }
                }
            }
        });

        server.ext('onPreStart', () => {

            throw new Error('prestart boom');
        });

        await expect(server.initialize()).to.reject('prestart boom');

        const labels = server._core.bootRollback.errors.map((entry) => entry.label);
        expect(labels).to.include('cache-stop');
        expect(server._core.phase).to.equal('invalid');

        await server.stop().catch(Hoek.ignore);
    });
});


describe('Once-only shutdown', () => {

    it('runs the release pipeline once for concurrent shutdown signals and marks duplicates', async () => {

        const server = Hapi.server();
        let preStopCount = 0;

        server.ext('onPreStop', async () => {

            ++preStopCount;
            await Hoek.wait(20);
        });

        await server.start();

        const socket = await internals.socket(server);
        await Hoek.wait(30);

        const [first, second, third] = await Promise.all([
            server.shutdown({ timeout: 1000 }),
            server.shutdown(),
            server.shutdown()
        ]);

        expect(preStopCount).to.equal(1);
        expect(first.ok).to.equal(true);
        expect(first.status).to.equal('stopped');
        expect(first.duplicate).to.equal(false);
        expect(second.duplicate).to.equal(true);
        expect(third.duplicate).to.equal(true);
        expect(second.reason).to.equal(first.reason);

        const fourth = await server.shutdown();
        expect(fourth.duplicate).to.equal(true);
        expect(fourth.status).to.equal('stopped');

        expect(server.listener.listening).to.equal(false);
        await Hoek.wait(20);
        expect(server._core.sockets.size).to.equal(0);
        socket.destroy();
    });

    it('starts a fresh once-only shutdown coordinator after a restart', async () => {

        const server = Hapi.server();

        await server.start();
        const first = await server.shutdown({ timeout: 100 });
        expect(first.ok).to.equal(true);
        expect(first.duplicate).to.equal(false);

        await server.start();

        const second = await server.shutdown({ timeout: 100 });
        expect(second.ok).to.equal(true);
        expect(second.duplicate).to.equal(false);

        const third = await server.shutdown();
        expect(third.duplicate).to.equal(true);
    });

    it('runs the stop pipeline again when a newer initialization generation exists', async () => {

        const server = Hapi.server();

        await server.start();
        await server.stop({ timeout: 100 });

        expect(server._core.phase).to.equal('stopped');
        const generationAfterStop = server._core.generation;

        // A failed re-initialization bumps the generation and rolls back to stopped.

        server.ext('onPreStart', () => {

            throw new Error('second boot fail');
        });

        await expect(server.initialize()).to.reject('second boot fail');

        expect(server._core.phase).to.equal('stopped');
        expect(server._core.generation).to.equal(generationAfterStop + 1);
        expect(server._core.lastStop.generation).to.not.equal(server._core.generation);

        // The repeated stop signal belongs to the new generation and releases resources.

        const outcome = await server.stop({ timeout: 100 });
        expect(outcome.status).to.equal('stopped');
        expect(server._core.phase).to.equal('stopped');
    });

    it('coalesces concurrent legacy stop calls when coalesce is requested', async () => {

        const server = Hapi.server();
        let preStopCount = 0;

        server.ext('onPreStop', async () => {

            ++preStopCount;
            await Hoek.wait(10);
        });

        await server.start();

        const first = server.stop({ coalesce: true });
        const second = server.stop({ coalesce: true });

        const [outcome1, outcome2] = await Promise.all([first, second]);

        expect(preStopCount).to.equal(1);
        expect(outcome2).to.equal(outcome1);
        expect(outcome1.status).to.equal('stopped');
    });

    it('returns the cached outcome for repeated sequential stop signals', async () => {

        const server = Hapi.server();
        let preStopCount = 0;

        server.ext('onPreStop', () => {

            ++preStopCount;
        });

        await server.start();

        const first = await server.stop({ timeout: 500 });
        const second = await server.stop({ timeout: 500 });

        expect(preStopCount).to.equal(1);
        expect(second).to.equal(first);
        expect(first.reason).to.equal('drained');
    });

    it('keeps the legacy phase rejection for a concurrent plain stop', async () => {

        const server = Hapi.server();
        server.ext('onPreStop', async () => {

            await Hoek.wait(20);
        });

        await server.start();

        const stopping = server.stop();
        await expect(server.stop()).to.reject('Cannot stop server while in stopping phase');
        await stopping;
    });

    it('distinguishes natural drain from timeout force-close', async () => {

        // Natural drain: idle socket is ended without the grace timer firing.

        const natural = Hapi.server();
        await natural.start();
        const idleSocket = await internals.socket(natural);
        await Hoek.wait(30);

        const naturalOutcome = await natural.stop({ timeout: 2000 });

        expect(naturalOutcome.reason).to.equal('drained');
        expect(naturalOutcome.timedOut).to.equal(false);
        expect(naturalOutcome.drained).to.equal(true);
        expect(naturalOutcome.forcedConnections).to.equal(0);
        idleSocket.destroy();

        // Timeout: an abandoned in-flight request keeps the connection open until the
        // grace timeout forces it closed.

        const timed = Hapi.server();
        timed.route({ method: 'GET', path: '/', handler: (request, h) => h.abandon });
        await timed.start();

        const activeSocket = await internals.socket(timed);
        activeSocket.write('GET / HTTP/1.0\r\nHost: test\r\n\r\n');
        await Hoek.wait(20);

        const bench = new Hoek.Bench();
        const timeoutOutcome = await timed.stop({ timeout: 50 });

        expect(bench.elapsed()).to.be.at.least(40);
        expect(timeoutOutcome.reason).to.equal('timeout');
        expect(timeoutOutcome.timedOut).to.equal(true);
        expect(timeoutOutcome.drained).to.equal(false);
        expect(timeoutOutcome.forcedConnections).to.be.at.least(1);

        activeSocket.destroy();
    });

    it('reports not-listening drain for an initialize-only server', async () => {

        const server = Hapi.server();
        await server.initialize();

        const outcome = await server.stop({ timeout: 100 });

        expect(outcome.reason).to.equal('not-listening');
        expect(outcome.timedOut).to.equal(false);
        expect(outcome.drained).to.equal(true);
    });

    it('captures stop pipeline failures as recoverable shutdown results', async () => {

        const server = Hapi.server();
        let failOnce = true;

        server.ext('onPreStop', () => {

            if (failOnce) {
                failOnce = false;
                throw new Error('shutdown pipeline boom');
            }
        });

        await server.start();

        const failed = await server.shutdown({ timeout: 100 });

        expect(failed.ok).to.equal(false);
        expect(failed.status).to.equal('failed');
        expect(failed.duplicate).to.equal(false);
        expect(failed.error.message).to.equal('shutdown pipeline boom');
        expect(failed.phase).to.equal('invalid');

        const duplicate = await server.shutdown();
        expect(duplicate.duplicate).to.equal(true);
        expect(duplicate.ok).to.equal(false);

        // Legacy stop runs the (now succeeding) extension and releases the listener.

        await server.stop();
        expect(server.listener.listening).to.equal(false);
    });
});


describe('Compatibility', () => {

    it('supports an ordinary single plugin with server.method and routes', async () => {

        const server = Hapi.server();

        const plugin = {
            name: 'ordinary',
            register: (srv) => {

                srv.method('greet', (name) => `hi ${name}`);
                srv.route({
                    method: 'GET',
                    path: '/greet/{name}',
                    handler: (request) => server.methods.greet(request.params.name)
                });
            }
        };

        await server.register(plugin);
        await server.start();

        const res = await server.inject('/greet/codex');
        expect(res.statusCode).to.equal(200);
        expect(res.payload).to.equal('hi codex');

        const outcome = await server.stop({ timeout: 500 });
        expect(outcome.status).to.equal('stopped');
        expect(['drained', 'timeout', 'clean-disabled', 'not-listening']).to.include(outcome.reason);
    });

    it('keeps plugin realm extension isolation working with the rollback journal', async () => {

        const server = Hapi.server();

        const plugin = {
            name: 'realm-plugin',
            register: (srv) => {

                srv.ext('onPreAuth', (request, h) => {

                    request.app.realmHit = true;
                    return h.continue;
                }, { sandbox: 'plugin' });

                srv.route({
                    method: 'GET',
                    path: '/realm',
                    handler: (request) => {

                        return request.app.realmHit ? 'realm' : 'no';
                    }
                });
            }
        };

        await server.register(plugin);
        await server.start();

        const realmRes = await server.inject('/realm');
        expect(realmRes.payload).to.equal('realm');

        const rootRes = await server.inject('/other');
        expect(rootRes.statusCode).to.equal(404);

        await server.stop();
    });
});
