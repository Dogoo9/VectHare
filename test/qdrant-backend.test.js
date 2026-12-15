import assert from 'node:assert/strict';
import test from 'node:test';

import { QdrantBackend } from '../qdrant-backend.js';

test('point IDs are stable and isolated by tenant', () => {
    const backend = new QdrantBackend();
    const alice = { type: 'chat', sourceId: 'alice', embeddingSource: 'transformers' };
    const bob = { ...alice, sourceId: 'bob' };

    assert.equal(backend._getPointId(123, alice), backend._getPointId(123, alice));
    assert.notEqual(backend._getPointId(123, alice), backend._getPointId(123, bob));
    assert.match(backend._getPointId(123, alice), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
});

test('insert uses tenant-specific IDs while preserving VectHare hashes', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    const requests = [];
    backend._request = async (method, endpoint, body) => {
        requests.push({ method, endpoint, body });
        if (endpoint === '/collections') return { result: { collections: [{ name: 'vecthare_main' }] } };
        if (method === 'GET') return { result: { config: { params: { vectors: { size: 2 } } } } };
        return { result: {} };
    };

    const tenant = { type: 'chat', sourceId: 'chat-1', embeddingSource: 'transformers' };
    await backend.insertVectors('vecthare_main', [{ hash: 42, text: 'hello', vector: [0.1, 0.2] }], tenant);

    const upsert = requests.find(request => request.endpoint.includes('/points?wait=true'));
    assert.equal(upsert.body.points[0].hash, undefined);
    assert.equal(upsert.body.points[0].payload.hash, 42);
    assert.equal(upsert.body.points[0].id, backend._getPointId(42, tenant));
});

test('delete scopes matching hashes to the requested tenant', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    let deletion;
    backend._request = async (method, endpoint, body) => {
        deletion = { method, endpoint, body };
        return { result: {} };
    };

    await backend.deleteVectors('vecthare_main', ['42'], {
        type: 'chat',
        sourceId: 'chat-1',
        embeddingSource: 'transformers',
    });

    assert.equal(deletion.method, 'POST');
    assert.deepEqual(deletion.body, {
        filter: {
            must: [
                { key: 'hash', match: { any: [42] } },
                { key: 'type', match: { value: 'chat' } },
                { key: 'sourceId', match: { value: 'chat-1' } },
                { key: 'embeddingSource', match: { value: 'transformers' } },
            ],
        },
    });
});

test('a dimension mismatch fails without deleting any collection', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    const methods = [];
    backend._request = async (method, endpoint) => {
        methods.push(method);
        if (endpoint === '/collections') return { result: { collections: [{ name: 'lore' }] } };
        return { result: { config: { params: { vectors: { size: 768 } } } } };
    };

    await assert.rejects(
        backend.insertVectors('lore', [{ hash: 1, text: 'hello', vector: [0.1, 0.2] }]),
        /dimension.*expected dim: 768, got 2/,
    );
    assert.equal(methods.includes('DELETE'), false);
    assert.equal(methods.includes('PUT'), false);
});

test('hybrid fusion uses the client text weight', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    backend._request = async (method, endpoint) => {
        if (endpoint === '/collections') return { result: { collections: [{ name: 'lore' }] } };
        const point = { score: 0.5, payload: { hash: 1, text: 'mira' } };
        if (endpoint.endsWith('/points/search')) return { result: [point] };
        return { result: { points: [point] } };
    };

    const [result] = await backend.hybridQuery('lore', [1, 0], ['mira'], 5, {
        fusionMethod: 'weighted', vectorWeight: 0.7, textWeight: 0.3,
    });
    assert.ok(Math.abs(result.score - (0.7 * 0.5 + 0.3)) < 1e-9);
});

test('collection names keep the entire logical ID', () => {
    const backend = new QdrantBackend();
    for (const prefix of ['', 'openai:', 'qdrant:openai:']) {
        assert.equal(backend._parseCollectionName(prefix + 'vh:chat:one'), 'vh:chat:one');
        assert.equal(backend._parseCollectionName(prefix + 'vh:chat:two'), 'vh:chat:two');
    }
});

test('shared inserts preserve nested metadata and every operation scopes by content_type', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    const name = 'vecthare_multitenancy';
    const requests = [];
    backend._request = async (method, endpoint, body) => {
        if (endpoint === '/collections') return { result: { collections: [{ name }] } };
        if (method === 'GET') return { result: {} };
        requests.push({ endpoint, body });
        return { result: endpoint.endsWith('/search') ? [] : { points: [] } };
    };
    const item = {
        hash: 42, text: 'same text', index: 0, vector: [1, 0],
        metadata: { importance: 0, isSummaryChunk: true, parentHash: 0, conditions: { enabled: true } },
    };
    const tenant = { sourceId: 'first' };
    await backend.insertVectors(name, [item], tenant);
    await backend.insertVectors(name, [item], { sourceId: 'second' });
    const [first, second] = requests.splice(0).map(request => request.body.points[0]);
    assert.notEqual(first.id, second.id);
    assert.equal(first.payload.content_type, 'first');
    assert.equal(first.payload.index, 0);
    for (const [key, value] of Object.entries(item.metadata)) assert.deepEqual(first.payload[key], value);
    await backend.queryCollection(name, [1, 0], 1, tenant);
    await backend.hybridQuery(name, [1, 0], ['same'], 1, {}, tenant);
    await backend.listItems(name, tenant);
    await backend.getSavedHashes(name, tenant);
    await backend.getItem(name, 42, tenant);
    await backend.deleteVectors(name, [42], tenant);
    await backend.purgeCollection(name, tenant);
    assert.equal(requests.length, 8);
    for (const { body } of requests) {
        assert.ok(body.filter.must.some(c => c.key === 'content_type' && c.match.value === 'first'));
    }
});

test('failed text replacement never deletes the original point', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    backend.getItem = async () => ({ hash: 42, metadata: { embeddingModel: 'old' } });
    backend.insertVectors = async () => { throw new Error('upsert failed'); };
    let deleted = false;
    backend.deleteVectors = async () => { deleted = true; };
    await assert.rejects(backend.updateItem('lore', 42, { hash: 23 }), /upsert failed/);
    assert.equal(deleted, false);
});

test('metadata edits retain the original ID and tenant on legacy shared points', async () => {
    const backend = new QdrantBackend();
    backend.baseUrl = 'http://qdrant.test';
    const original = {
        id: 17, vector: [1, 0],
        payload: { hash: 42, text: 'original', content_type: 'first', sourceId: 'unknown', embeddingModel: 'test' },
    };
    let updated;
    backend._request = async (method, endpoint, body) => {
        if (endpoint.endsWith('/scroll')) return { result: { points: [original] } };
        assert.equal(method, 'PUT');
        updated = body.points[0];
    };
    await backend.updateItemMetadata('vecthare_multitenancy', '42', {
        content_type: 'other', text: 'changed', importance: 0, hash: 0,
    }, { sourceId: 'first' });
    assert.deepEqual(JSON.parse(JSON.stringify(updated)), {
        ...original, payload: { ...original.payload, importance: 0 },
    });
});
