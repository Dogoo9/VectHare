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
    const list = t.mock.method(qdrantBackend, 'listItems', async () => []);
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
                return [text, url, model, directories.root];
            }`;
            return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
        },
    });
    t.after(() => hooks.deregister());
    const query = t.mock.method(qdrantBackend, 'queryVectors', async () => []);
    const hybrid = t.mock.method(qdrantBackend, 'hybridQuery', async () => []);
    const body = { ...embedded, source: 'llamacpp', searchText: 'hello', apiUrl: 'http://localhost:8081' };
    const extra = { req: { user: { directories: { root: 'test-user' } } } };
    for (const [route, mock, model] of [['query', query, 'embed-model'], ['hybrid-query', hybrid, '']]) {
        const result = await call('POST /chunks/' + route, { ...body, model }, extra);
        assert.equal(result.status, 200);
        assert.deepEqual(mock.mock.calls[0].arguments[1], ['prefix: hello', body.apiUrl, model, 'test-user']);
    }
});
