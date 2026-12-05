'use strict';

const Call = require('@hapi/call');
const Hoek = require('@hapi/hoek');


const internals = {};


// Clone an existing router into a fresh, mutable copy without touching the source

exports.clone = function (router) {

    const copy = new Call.Router(router.settings);

    const reAdd = (table, vhost) => {

        for (const [method, map] of table) {
            for (const record of map.routes) {
                copy.add({ method, path: record.path, vhost, analysis: { segments: record.segments, params: record.params, fingerprint: record.fingerprint }, id: record.route.settings?.id }, record.route);
            }
        }
    };

    reAdd(router.routes, '*');

    if (router.vhosts) {
        for (const [vhost, table] of router.vhosts) {
            reAdd(table, vhost);
        }
    }

    copy.specials = {
        badRequest: router.specials.badRequest,
        notFound: router.specials.notFound,
        options: router.specials.options
    };

    return copy;
};


// Stage a single route (all its vhost variants) on a scratch router.
// Re-adding an identical existing definition is a no-op (idempotent).
// Any conflict throws and leaves the scratch router unusable so the caller discards it.

exports.stage = function (router, route) {

    const vhosts = [].concat(route.settings.vhost ?? '*');

    for (const vhost of vhosts) {
        const id = route.settings.id;

        // Idempotent: same method, path (fingerprint) and vhost already registered identically

        const existing = internals.find(router, route.method, route.fingerprint, vhost);
        if (existing) {
            Hoek.assert(internals.sameDefinition(existing.route, route), 'New route', route.path, 'conflicts with existing', existing.path, internals.origin(existing.route));

            if (id) {
                Hoek.assert(router.ids.get(id) === existing, 'Route id', id, 'for path', route.path, 'conflicts with existing path', router.ids.get(id)?.path);
            }

            route.fingerprint = existing.fingerprint;
            route.params = existing.params;
            continue;
        }

        const record = router.add({ method: route.method, path: route.path, vhost, analysis: route._analysis, id }, route);
        route.fingerprint = record.fingerprint;
        route.params = record.params;
    }
};


internals.find = function (router, method, fingerprint, vhost) {

    const table = vhost === '*' ? router.routes : router.vhosts?.get(vhost);
    const map = table?.get(method);
    if (!map) {
        return null;
    }

    for (const record of map.routes) {
        if (record.fingerprint === fingerprint) {
            return record;
        }
    }

    return null;
};


internals.sameDefinition = function (existing, route) {

    // Cheap guards first (path, method and fingerprint already matched by internals.find);
    // the full settings comparison also distinguishes a reused handler/options from a
    // re-declaration of the same path, and compares functions by reference.

    return existing.settings.id === route.settings.id &&
        Hoek.deepEqual(existing.settings, route.settings, { prototype: false });
};


internals.origin = function (route) {

    const plugin = route.realm?.plugin;
    return plugin ? ` (registered by plugin '${plugin}')` : '';
};
