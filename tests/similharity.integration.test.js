import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { StandardBackend } from '../backends/standard.js';
import { PLUGIN_API } from '../backends/similharity-backend.js';

// Opt in with SIMILHARITY_PATH=/path/to/plugins/similharity on Node 22.13+.
// Real plugin handlers and Vectra files, no live ST process or network.
it.runIf(process.env.SIMILHARITY_PATH)('round trips Vectra data through the installed plugin', async () => {
    const { init } = createRequire(import.meta.url)(resolve(process.env.SIMILHARITY_PATH, 'index.js'));
    const routes = new Map();
    const middleware = [];
    const router = { use: handler => middleware.push(handler) };
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        router[method] = (path, handler) => routes.set(method.toUpperCase() + ' ' + path, handler);
    }
    await init(router);
    const vectors = await mkdtemp(join(tmpdir(), 'vh-roundtrip-'));
    const inputs = [];
    const calls = [];
    vi.stubGlobal('fetch', async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : {};
        if (String(url).startsWith('http://provider.invalid/')) {
            inputs.push(body.input);
            return Response.json({ data: [{ embedding: [1, 0] }] });
        }
        const path = url.slice(PLUGIN_API.length);
        const params = {};
        let route = path;
        if (path === '/backend/init/vectra') {
            params.backend = 'vectra';
            route = '/backend/init/:backend';
        } else if (path === '/chunks/8/text') {
            params.hash = '8';
            route = '/chunks/:hash/text';
        }
        const req = { path, params, query: {}, body, user: { directories: { vectors } } };
        const res = {
            status(code) { this.code = code; return this; },
            json(value) { this.response = Response.json(value, { status: this.code || 200 }); return this; },
        };
        for (const handle of middleware) {
            await handle(req, res, () => {});
            if (res.response) return res.response;
        }
        calls.push(path);
        const handler = routes.get(options.method + ' ' + route);
        if (!handler) throw new Error('Unexpected route ' + route);
        await handler(req, res);
        return res.response;
    });
    try {
        const backend = new StandardBackend();
        const settings = {
            source: 'koboldcpp', inference_request_args: { apiUrl: 'http://provider.invalid' },
            embedding_query_prefix: 'Q: ', embedding_document_prefix: 'D: ',
        };
        await backend.initialize(settings);
        expect(backend.pluginAvailable).toBe(true);
        const original = { hash: 8, text: 'Mara at the quay', keywords: ['Mara'], index: 4 };
        await backend.insertVectorItems('port', [original], settings);
        await backend.insertVectorItems('inn', [{ hash: 9, text: 'Rowan', vector: [0, 1] }], settings);
        expect(inputs).toEqual(['D: Mara at the quay']);
        const page = await backend.listChunks('port', settings, { hashesOnly: true });
        expect(page.items).toEqual([{ hash: 8 }]);
        const hits = await backend.queryMultipleCollections(['port', 'inn'], 'Mara', 4, 0.5, settings);
        expect(inputs).toEqual(['D: Mara at the quay', 'Q: Mara']);
        expect(calls.filter(path => path === '/chunks/query-multi')).toHaveLength(1);
        expect(hits.port.metadata[0]).toMatchObject({ ...original, score: 1 });
        expect(hits.inn.hashes).toEqual([]);
        await backend.updateChunkText('port', 8, 'Mara on the bridge', settings);
        expect(inputs.at(-1)).toBe('D: Mara on the bridge');
        const changed = await backend.queryCollection('port', 'Mara', 1, settings, [1, 0]);
        expect(changed.metadata[0]).toMatchObject({ hash: 8, text: 'Mara on the bridge', keywords: ['Mara'] });
        await backend.deleteVectorItems('port', [8], settings);
        expect((await backend.listChunks('port', settings)).total).toBe(0);
        expect((await backend.listChunks('inn', settings)).total).toBe(1);
    } finally {
        vi.unstubAllGlobals();
        await rm(vectors, { recursive: true, force: true });
    }
});
