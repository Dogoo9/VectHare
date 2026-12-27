// In-process Similharity routes with a temporary 2,000-chunk index and no model.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { init } from '../index.js';
import { QdrantBackend } from '../qdrant-backend.js';

const routes = new Map();
const noop = () => {};
await init({ post: (name, fn) => routes.set(name, fn), get: noop, patch: noop, use: noop });
const vectors = await mkdtemp(path.join(tmpdir(), 'similharity-benchmark-'));
const vector = Array.from({ length: 128 }, (_, i) => Math.sin(i));
const items = Array.from({ length: 2000 }, (_, i) => ({
    hash: i + 1, text: 'Chapter ' + i + ' ' + 'Mara crossed the river. '.repeat(12),
    vector: vector.map((n, j) => n + Math.cos(i + j)),
}));

async function call(action, data) {
    const req = { body: { backend: 'vectra', collectionId: 'story', ...data }, user: { directories: { vectors } } };
    let response;
    await routes.get('/chunks/' + action)(req, { json(value) { response = value; } });
    assert.equal(response.success, true);
    return response;
}

try {
    await call('insert', { items });
    const query = () => call('query', { queryVector: vector, topK: 10 });
    await query();
    const times = [];
    for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const result = await query();
        times.push(performance.now() - start);
        assert.equal(result.count, 10);
    }
    const list = await call('list', { limit: items.length, hashesOnly: true });
    assert.deepEqual(list.items.map(i => i.hash), items.map(i => i.hash));
    console.log('Vectra median warm query (ms)', times.sort((a, b) => a - b)[10].toFixed(2));
    console.log('Hash sync response bytes', Buffer.byteLength(JSON.stringify(list)));
} finally {
    await rm(vectors, { recursive: true, force: true });
}

const qdrant = new QdrantBackend();
qdrant.baseUrl = 'http://example.invalid';
let requests = 0;
qdrant._request = async (_, endpoint) => {
    requests++;
    if (endpoint === '/collections') return { result: { collections: [{ name: 'story' }] } };
    return { result: [] };
};
for (let i = 0; i < 20; i++) await qdrant.queryCollection('story', vector);
console.log('Qdrant requests for 20 searches (mock)', requests);
