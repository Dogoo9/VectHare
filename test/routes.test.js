import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { extractSearchKeywords, init } from '../index.js';
import qdrantBackend from '../qdrant-backend.js';

const routes = new Map();
const middleware = [];
const router = { use: handler => middleware.push(handler) };
for (const method of ['get', 'post', 'patch', 'delete', 'put']) {
    router[method] = (route, handler) => routes.set(`${method.toUpperCase()} ${route}`, handler);
}
await init(router);

async function call(route, body, extra = {}) {
    const result = { status: 200 };
    const res = {
        status(code) { result.status = code; return res; },
        json(value) { result.body = value; return res; },
    };
    const req = { body, path: route.split(' ')[1], query: {}, params: {}, user: { directories: { vectors: extra.vectors } }, ...extra.req };
    let passed = true;
    for (const handler of middleware) {
        passed = false;
        handler(req, res, () => { passed = true; });
        if (!passed) return result;
    }
    await routes.get(route)(req, res);
    return result;
}

function captureEmbeddings(t) {
    const inputs = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        inputs.push(JSON.parse(options.body).input);
        return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
    });
    return inputs;
}

const embedded = { backend: 'qdrant', collectionId: 'lore', source: 'koboldcpp', embeddingPrefix: 'prefix: ' };

test('open-folder passes a hostile folder name as one argument and never runs it', { skip: process.platform !== 'linux' }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'similharity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const name = '$(touch pwned)';
    const vectors = path.join(root, 'vectors');
    const folder = path.join(vectors, 'transformers', name);
    const bin = path.join(root, 'bin');
    const argsFile = path.join(root, 'args');
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s' "$1" > '${argsFile}.tmp'\nmv '${argsFile}.tmp' '${argsFile}'\n`, { mode: 0o755 });
    const previous = { path: process.env.PATH, cwd: process.cwd() };
    process.env.PATH = `${bin}:${previous.path}`;
    process.chdir(root);
    t.after(() => { process.env.PATH = previous.path; process.chdir(previous.cwd); });

    const response = await call('POST /open-folder', { backend: 'vectra', collectionId: name }, { vectors });
    assert.equal(response.status, 200);
    let opened;
    for (let i = 0; i < 200 && opened === undefined; i++) {
        opened = await fs.readFile(argsFile, 'utf8').catch(() => undefined);
        if (opened === undefined) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(opened, await fs.realpath(folder));
    await assert.rejects(fs.access(path.join(root, 'pwned')));
});

test('open-folder rejects traversal and symlinks outside the vectors directory', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'similharity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const vectors = path.join(root, 'vectors');
    await fs.mkdir(path.join(vectors, 'transformers'), { recursive: true });
    await fs.mkdir(path.join(root, 'outside'));
    await fs.symlink(path.join(root, 'outside'), path.join(vectors, 'transformers', 'link'));

    assert.equal((await call('POST /open-folder', { backend: 'vectra', collectionId: '..' }, { vectors })).status, 400);
    assert.equal((await call('POST /open-folder', { backend: 'vectra', collectionId: 'link' }, { vectors })).status, 400);
    assert.equal((await call('POST /open-folder', { backend: 'vectra', collectionId: 'missing' }, { vectors })).status, 404);
});

test('removed backends get a clear 400', async () => {
    for (const backend of ['lancedb', 'milvus']) {
        const response = await call('POST /chunks/list', { backend, collectionId: 'lore' });
        assert.equal(response.status, 400);
        assert.match(response.body.error, new RegExp(`Unsupported backend: ${backend}`));
    }
});

test('embeddingPrefix reaches query embeddings only', async t => {
    const inputs = captureEmbeddings(t);
    t.mock.method(qdrantBackend, 'queryVectors', async () => []);
    assert.equal((await call('POST /chunks/query', { ...embedded, searchText: 'hello' })).status, 200);
    assert.deepEqual(inputs, ['prefix: hello']);
});

test('hybrid query prefixes the embedding but not keywords', async t => {
    const inputs = captureEmbeddings(t);
    const hybrid = t.mock.method(qdrantBackend, 'hybridQuery', async () => []);
    await call('POST /chunks/hybrid-query', { ...embedded, searchText: 'The lantern, the Lantern and Mira!' });
    assert.deepEqual(inputs, ['prefix: The lantern, the Lantern and Mira!']);
    assert.deepEqual(hybrid.mock.calls[0].arguments[2], ['lantern', 'mira']);

    await call('POST /chunks/hybrid-query', { ...embedded, searchText: 'ignored words', keywords: ['Mira'] });
    assert.deepEqual(hybrid.mock.calls[1].arguments[2], ['Mira']);
});

test('insert and text update embed with the prefix and store plain text', async t => {
    const inputs = captureEmbeddings(t);
    const insert = t.mock.method(qdrantBackend, 'insertVectors', async () => {});
    const update = t.mock.method(qdrantBackend, 'updateItem', async () => {});
    await call('POST /chunks/insert', { ...embedded, items: [{ hash: 1, text: 'stored' }] });
    await call('PATCH /chunks/:hash/text', { ...embedded, text: 'edited' }, { req: { params: { hash: '1' } } });

    assert.deepEqual(inputs, ['prefix: stored', 'prefix: edited']);
    assert.equal(insert.mock.calls[0].arguments[1][0].text, 'stored');
    assert.equal(update.mock.calls[0].arguments[2].text, 'edited');
});

test('fallback keywords drop punctuation, stopwords and repeats and stop at ten', () => {
    assert.deepEqual(extractSearchKeywords("Well, the cat's CAT cat's and an owl."), ['well', "cat's", 'cat', 'owl']);
    assert.equal(extractSearchKeywords(Array.from({ length: 20 }, (_, i) => `word${i}`).join(' ')).length, 10);
});

test('Vectra retries replace a hash, respect topK and keep edits across requests', async t => {
    const vectors = await fs.mkdtemp(path.join(os.tmpdir(), 'similharity-index-'));
    t.after(() => fs.rm(vectors, { recursive: true, force: true }));
    const target = { backend: 'vectra', collectionId: 'notes' };
    const items = [
        { hash: 1, text: 'first', vector: [0, 1] },
        { hash: 2, text: 'second', vector: [1, 0] },
    ];
    await call('POST /chunks/insert', { ...target, items }, { vectors });
    await call('POST /chunks/insert', {
        ...target, items: [{ ...items[1], text: 'revised', metadata: { hash: 1, text: 'stale' } }],
    }, { vectors });
    const list = await call('POST /chunks/list', target, { vectors });
    assert.equal(list.body.total, 2);
    const query = await call('POST /chunks/query', { ...target, queryVector: [1, 0], topK: 1 }, { vectors });
    assert.equal(query.body.count, 1);
    assert.equal(query.body.results[0].hash, 2);
    assert.equal(query.body.results[0].text, 'revised');
    const req = { params: { hash: '2' } };
    await call('PATCH /chunks/:hash/metadata', { ...target, metadata: { importance: 0 } }, { vectors, req });
    const lookup = await call('GET /chunks/:hash', {}, { vectors, req: { ...req, query: target } });
    assert.equal(lookup.body.chunk.metadata.importance, 0);
    const deleted = await call('POST /chunks/delete', { ...target, hashes: [1, '1', '2'] }, { vectors });
    assert.equal(deleted.body.deleted, 2);
    assert.equal((await call('POST /chunks/list', target, { vectors })).body.total, 0);
});

test('shared routes accept legacy content_type filters and reject unscoped requests', async t => {
    const shared = { backend: 'qdrant', collectionId: 'vecthare_multitenancy' };
    const list = t.mock.method(qdrantBackend, 'listPage', async () => ({ items: [] }));
    const filter = { must: [{ key: 'content_type', match: { value: 'chat:a' } }] };
    assert.equal((await call('POST /chunks/list', { ...shared, filter })).status, 200);
    assert.deepEqual(list.mock.calls[0].arguments[1], { sourceId: 'chat:a' });
    const purge = t.mock.method(qdrantBackend, 'purgeAll', async () => {});
    assert.equal((await call('POST /chunks/purge', shared)).status, 400);
    assert.equal((await call('POST /chunks/purge', { ...shared, collectionId: 'qdrant:openai:vecthare_multitenancy' })).status, 400);
    assert.equal(purge.mock.callCount(), 0);
    assert.equal((await call('POST /chunks/hybrid-query', { collectionId: shared.collectionId, queryVector: [1, 0] })).status, 400);
    const req = { params: { hash: '42' }, query: { ...shared, filters: 'broken' } };
    assert.equal((await call('GET /chunks/:hash', {}, { req })).status, 400);
    const get = t.mock.method(qdrantBackend, 'getItem', async () => ({ hash: 42 }));
    req.query.filters = JSON.stringify({ sourceId: 'chat:a' });
    assert.equal((await call('GET /chunks/:hash', {}, { req })).status, 200);
    assert.deepEqual(get.mock.calls[0].arguments[2], { sourceId: 'chat:a' });
});

test('llama.cpp queries pass the model and user directories separately', async t => {
    const { registerHooks } = await import('node:module');
    if (!registerHooks) return t.skip('Requires Node module hooks');
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier !== '../../src/vectors/llamacpp-vectors.js') return next(specifier, context);
            const source = `export function getLlamaCppVector(text, url, model, directories) {
                directories.record([text, url, model, directories.root]);
                return [1, 0];
            }`;
            return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
        },
    });
    t.after(() => hooks.deregister());
    const query = t.mock.method(qdrantBackend, 'queryVectors', async () => []);
    const hybrid = t.mock.method(qdrantBackend, 'hybridQuery', async () => []);
    const body = { ...embedded, source: 'llamacpp', searchText: 'hello', apiUrl: 'http://localhost:8081' };
    const seen = [];
    const extra = { req: { user: { directories: { root: 'test-user', record: args => seen.push(args) } } } };
    for (const [route, mock, model] of [['query', query, 'embed-model'], ['hybrid-query', hybrid, '']]) {
        const result = await call('POST /chunks/' + route, { ...body, model }, extra);
        assert.equal(result.status, 200);
        assert.deepEqual(mock.mock.calls[0].arguments[1], [1, 0]);
        assert.deepEqual(seen.shift(), ['prefix: hello', body.apiUrl, model, 'test-user']);
    }
});

async function storage(t) {
    const vectors = await fs.mkdtemp(path.join(os.tmpdir(), 'similharity-store-'));
    t.after(() => fs.rm(vectors, { recursive: true, force: true }));
    return { vectors };
}

test('Vectra serializes overlapping writes and only sends requested hashes', async t => {
    const store = await storage(t);
    const target = { collectionId: 'story' };
    const rows = Array.from({ length: 12 }, (_, i) => ({ hash: i, vector: [1, i], text: 'line ' + i }));
    const writes = await Promise.all(rows.map(row => call('POST /chunks/insert', { ...target, items: [row] }, store)));
    assert.ok(writes.every(r => r.status === 200));
    const list = await call('POST /chunks/list', { ...target, offset: 2, limit: 4, includeVectors: true, hashesOnly: true }, store);
    assert.equal(list.body.total, rows.length);
    assert.equal(list.body.hasMore, true);
    assert.deepEqual(list.body.items, [2, 3, 4, 5].map(hash => ({ hash })));
});

test('Vectra cache follows external edits, account boundaries, model and purge', async t => {
    const a = await storage(t);
    const b = await storage(t);
    const target = { collectionId: 'lore', items: [{ hash: 1, text: 'before', vector: [1, 0] }] };
    await call('POST /chunks/insert', target, a);
    await call('POST /chunks/insert', { ...target, model: 'second' }, a);
    const list = (store, model = '') => call('POST /chunks/list', { collectionId: 'lore', model }, store);
    assert.equal((await list(a)).body.items[0].text, 'before');
    assert.equal((await list(b)).body.total, 0);
    assert.deepEqual(await fs.readdir(b.vectors), []);
    const file = path.join(a.vectors, 'transformers', 'lore', 'index.json');
    const index = JSON.parse(await fs.readFile(file, 'utf8'));
    index.items[0].metadata.text = 'changed by another writer';
    await fs.writeFile(file, JSON.stringify(index));
    assert.equal((await list(a)).body.items[0].text, 'changed by another writer');
    await call('POST /chunks/purge', { collectionId: 'lore' }, a);
    assert.equal((await list(a)).body.total, 0);
    assert.equal((await list(a, 'second')).body.total, 1);
    await call('POST /purge-all', {}, a);
    assert.equal((await list(a, 'second')).body.total, 0);
});

test('failed or incomplete vector batches leave the previous file intact and release queued writes', async t => {
    const store = await storage(t);
    const target = { collectionId: 'notes', source: 'bananabread' };
    const original = { ...target, items: [{ hash: 7, text: 'old', vector: [0, 1] }] };
    await call('POST /chunks/insert', original, store);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ embedding: [[1, 2]] }));
    t.mock.method(console, 'error', () => {});
    assert.equal((await call('POST /chunks/insert', {
        ...target, items: [{ hash: 7, text: 'new' }, { hash: 8, text: 'lost' }],
    }, store)).status, 500);
    assert.equal((await call('POST /chunks/insert', {
        ...target, items: [{ hash: 7, text: 'invalid', vector: [1] }],
    }, store)).status, 500);
    assert.equal((await call('POST /chunks/list', target, store)).body.items[0].text, 'old');
    assert.equal((await call('POST /chunks/insert', original, store)).status, 200);
    assert.deepEqual(await fs.readdir(path.join(store.vectors, target.source, target.collectionId)), ['index.json']);
});

test('multi-query embeds once, preserves input order, includes scores and contains a failed index', async t => {
    const store = await storage(t);
    const source = 'koboldcpp';
    for (const [collectionId, vector] of [['one', [1, 0]], ['two', [0, 1]]]) {
        const items = [{ hash: 1, text: collectionId, vector }];
        await call('POST /chunks/insert', { collectionId, source, items }, store);
    }
    const broken = path.join(store.vectors, source, 'broken');
    await fs.mkdir(broken);
    await fs.writeFile(path.join(broken, 'index.json'), '{');
    const seen = captureEmbeddings(t);
    t.mock.method(console, 'error', () => {});
    const body = { source, searchText: 'river', embeddingPrefix: 'query: ',
        targets: ['one', 'empty', 'broken', 'two'].map(collectionId => ({ collectionId })) };
    const { results } = (await call('POST /chunks/query-multi', body, store)).body;
    assert.deepEqual(seen, ['query: river']);
    assert.equal(results[0].results[0].score, 1);
    assert.equal(results[0].results[0].text, 'one');
    assert.deepEqual(results[1].results, []);
    assert.match(results[2].error, /failed/);
    assert.equal(results[3].results[0].score, 0);
    const supplied = await call('POST /chunks/query-multi', { ...body, queryVector: [0, 1], threshold: 0.1 }, store);
    assert.deepEqual(supplied.body.results[0].results, []);
    assert.equal(supplied.body.results[3].results[0].score, 1);
    assert.equal(seen.length, 1);
});

test('multi-query validates every shared tenant before inference and limits concurrent searches', async t => {
    const seen = captureEmbeddings(t);
    const route = 'POST /chunks/query-multi';
    const target = { collectionId: 'vecthare_multitenancy', filters: { sourceId: 'a' } };
    const body = { backend: 'qdrant', source: 'koboldcpp', searchText: 'question' };
    for (const targets of [[], Array(65).fill(target), [target, { collectionId: target.collectionId }]]) {
        assert.equal((await call(route, { ...body, targets })).status, 400);
    }
    assert.equal(seen.length, 0);
    let current = 0, maximum = 0;
    t.mock.method(qdrantBackend, 'queryVectors', async (_name, _vector, _topK, _threshold, filters) => {
        current++;
        maximum = Math.max(maximum, current);
        await new Promise(resolve => setImmediate(resolve));
        current--;
        return [{ text: filters.sourceId }];
    });
    const targets = Array.from({ length: 9 }, (_, i) => ({ ...target, filters: { sourceId: String(i) } }));
    const result = await call(route, { ...body, targets });
    assert.equal(maximum, 4);
    assert.equal(seen.length, 1);
    assert.deepEqual(result.body.results.map(r => r.results[0].text), targets.map(t => t.filters.sourceId));
});

test('Qdrant config is per user and a failed reconnect preserves the active client', async t => {
    const user = root => ({ req: { user: { directories: { root } }, params: { backend: 'qdrant' } } });
    const urls = [];
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
        if (url.startsWith('https://bad.')) return new Response('bad', { status: 400 });
        urls.push([new URL(url).hostname, headers['api-key']]);
        return Response.json({ result: [] });
    });
    const connect = name => call('POST /backend/init/:backend', { url: 'https://' + name + '.invalid', apiKey: name }, user(name));
    await connect('one');
    await connect('two');
    const fail = await call('POST /backend/init/:backend', { url: 'https://bad.invalid' }, user('one'));
    assert.equal(fail.status, 500);
    const query = name => call('POST /chunks/query', { backend: 'qdrant', collectionId: 'a', queryVector: [1, 2] }, user(name));
    await query('one');
    await query('two');
    assert.deepEqual(urls.slice(-2), [['one.invalid', 'one'], ['two.invalid', 'two']]);
});

test('host batch adapter gets ordered batches with one prefix and the current user directories', async t => {
    const { registerHooks } = await import('node:module');
    if (!registerHooks) return t.skip('Requires Node module hooks');
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier !== '../../src/vectors/ollama-vectors.js') return next(specifier, context);
            const source = `export function getOllamaBatchVector(texts, url, model, keep, directories) {
                directories.calls.push([texts, url, model, keep]);
                return texts.map(s => [Number(s.slice(2)), 1]);
            }`;
            return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
        },
    });
    t.after(() => hooks.deregister());
    const calls = [];
    const texts = Array.from({ length: 33 }, (_, i) => String(i));
    const response = await call('POST /batch-embeddings', {
        source: 'ollama', model: 'embed', texts, apiUrl: 'http://test.invalid', embeddingPrefix: 'x:', keep: true,
    }, { req: { user: { directories: { calls } } } });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.map(c => c[0].length), [16, 16, 1]);
    assert.deepEqual(calls[0].slice(1), ['http://test.invalid', 'embed', true]);
    assert.deepEqual(response.body.embeddings.map(v => v[0]), texts.map(Number));
});

test('discovery counts cached indexes by model and rejects wrong-dimension queries', async t => {
    const store = await storage(t);
    const base = { collectionId: 'story', model: 'one', items: [{ hash: 7, text: 'key', vector: [0, 1] }] };
    await call('POST /chunks/insert', base, store);
    await call('POST /chunks/insert', { ...base, model: 'two' }, store);
    const discovered = await call('GET /collections', {}, store);
    assert.equal(discovered.body.collections[0].chunkCount, 2);
    assert.equal(discovered.body.collections[0].modelCount, 2);
    t.mock.method(console, 'error', () => {});
    const invalid = await call('POST /chunks/query', { ...base, queryVector: [1] }, store);
    assert.match(invalid.body.error, /dimensions/);
});

test('Qdrant validates each physical collection name before calling the embedding provider', async t => {
    const requests = captureEmbeddings(t);
    for (const collectionId of ['ollama:', 'a/b', '.', 'a?b', 'a#b', '%41']) {
        const target = { ...embedded, searchText: 'query', collectionId };
        assert.equal((await call('POST /chunks/query', target)).status, 400);
        const multi = { ...embedded, searchText: 'query', targets: [{ collectionId }] };
        assert.equal((await call('POST /chunks/query-multi', multi)).status, 400);
    }
    assert.deepEqual(requests, []);
});

test('a superseded Qdrant connection cannot overwrite a newer connection for the same user', async t => {
    const user = { req: { user: { directories: { root: 'reconnect' } }, params: { backend: 'qdrant' } } };
    const api = 'https://example.invalid/proxy/';
    const urls = [];
    let finish;
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async url => {
        urls.push(url);
        if (url.includes('/old/')) await new Promise(resolve => { finish = resolve; });
        return Response.json({ result: [] });
    });
    const connect = name => call('POST /backend/init/:backend', { url: api + name + '/' }, user);
    const old = connect('old');
    assert.equal((await connect('new')).status, 200);
    finish();
    assert.equal((await old).status, 500);
    await call('POST /chunks/query', { ...embedded, queryVector: [1, 0] }, user);
    assert.equal(urls.at(-1), api + 'new/collections/lore/points/search');
});

test('BananaBread embedding and reranking preserve reverse proxy prefixes', async t => {
    const urls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        urls.push(url);
        return Response.json({ embedding: [1, 2] });
    });
    for (const path of ['', '/v1/', '/embedding', '/v1/embeddings', '/v1/rerank']) {
        const apiUrl = 'https://example.invalid/prefix' + path + '?model=example';
        const embedding = await call('POST /get-embedding', { apiUrl, source: 'bananabread', text: 'query' });
        assert.equal(embedding.status, 200);
        await call('POST /rerank', { apiUrl, query: 'query', documents: ['abc'] });
        assert.deepEqual(urls.splice(0), [
            'https://example.invalid/prefix/embedding?model=example',
            'https://example.invalid/prefix/v1/rerank?model=example',
        ]);
    }
});

test('Vectra stable edits preserve the hash and metadata even after an interrupted save', async t => {
    const { LocalIndex } = (await import('vectra')).default;
    const store = await storage(t);
    const target = { source: 'koboldcpp', collectionId: 'plot' };
    const item = { hash: 8, vector: [0, 1], text: 'old', metadata: { tags: ['key'] } };
    await call('POST /chunks/insert', { ...target, items: [item] }, store);
    captureEmbeddings(t);
    t.mock.method(console, 'error', () => {});
    t.mock.method(LocalIndex.prototype, 'endUpdate', async () => { throw new Error('save failed'); }, { times: 1 });
    const edit = preserveHash => call('PATCH /chunks/:hash/text', { ...target, text: 'new', preserveHash },
        { ...store, req: { params: { hash: '8' } } });
    const list = async () => (await call('POST /chunks/list', { ...target, includeVectors: true }, store)).body.items;
    assert.equal((await edit(true)).status, 500);
    const [original] = await list();
    assert.equal(original.text, 'old');
    assert.deepEqual(original.vector, [0, 1]);
    assert.equal((await edit(true)).body.newHash, 8);
    const [updated] = await list();
    assert.equal(updated.hash, 8);
    assert.equal(updated.text, 'new');
    assert.deepEqual(updated.vector, [1, 0]);
    assert.deepEqual(updated.metadata.tags, ['key']);
    assert.notEqual((await edit()).body.newHash, 8);
});

test('Qdrant stable edits use one existing point and never delete it on failure', async t => {
    const req = { user: { directories: { root: 'editing' } }, params: { backend: 'qdrant', hash: '8' } };
    const attempts = [];
    const payload = { hash: 8, text: 'old', tags: ['key'], content_type: 'plot' };
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.endsWith('/collections')) return Response.json({ result: { collections: [] } });
        if (url.endsWith('/v1/embeddings')) return Response.json({ data: [{ embedding: [1, 0] }] });
        const body = JSON.parse(options.body);
        if (url.endsWith('/scroll')) {
            assert.ok(body.filter.must.some(c => c.key === 'content_type' && c.match.value === 'plot'));
            return Response.json({ result: { points: [{ id: 23, payload, vector: [0, 1] }] } });
        }
        attempts.push([options.method, body.points]);
        return attempts.length === 1 ? new Response('failed', { status: 400 }) : Response.json({ result: {} });
    });
    await call('POST /backend/init/:backend', { url: 'https://example.invalid' }, { req });
    const edit = () => call('PATCH /chunks/:hash/text', {
        ...embedded, collectionId: 'vecthare_multitenancy', filters: { sourceId: 'plot' }, text: 'new', preserveHash: true,
    }, { req });
    assert.equal((await edit()).status, 500);
    assert.equal((await edit()).body.newHash, 8);
    const expected = ['PUT', [{ id: 23, payload: { ...payload, text: 'new' }, vector: [1, 0] }]];
    assert.deepEqual(attempts, [expected, expected]);
});

test('Qdrant discovery reads physical names literally, even when they start with a provider', async t => {
    const directories = await storage(t);
    const req = { user: { directories }, params: { backend: 'qdrant' } };
    const paths = [];
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.endsWith('/collections')) return Response.json({ result: { collections: [{ name: 'openai:story' }] } });
        paths.push(new URL(url).pathname);
        return Response.json({ result: { points: [{ payload: { embeddingSource: 'openai' } }] } });
    });
    await call('POST /backend/init/:backend', { url: 'https://example.invalid' }, { req });
    const listing = await call('GET /collections', {}, { req });
    assert.equal(listing.body.collections[0].id, 'openai:story');
    assert.deepEqual(paths, ['/collections/openai:story/points/scroll']);
});
