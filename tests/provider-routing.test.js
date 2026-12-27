import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ backend: {
    pluginAvailable: true, getSavedHashes: vi.fn(async () => [7]), insertVectorItems: vi.fn(),
    deleteVectorItems: vi.fn(), updateChunkMetadata: vi.fn(), updateChunkText: vi.fn(), purgeVectorIndex: vi.fn(),
    queryCollection: vi.fn(async () => ({ hashes: [7], metadata: [{ hash: 7, text: 'key', score: 0.9 }] })),
    queryMultipleCollections: vi.fn(async ids => Object.fromEntries(ids.map(id => [id, { hashes: [7], metadata: [{ hash: 7, text: 'key', score: 0.9 }] }]))),
}, embedLocal: vi.fn(async (texts) => ({ vectors: texts.map(() => [0.5, 1]), model: 'nomic' })) }));
vi.mock('../../../shared.js', () => ({ isWebLlmSupported: () => true }));
vi.mock('../../../../textgen-settings.js', () => ({
    textgen_types: { LLAMACPP: 'llamacpp' },
    textgenerationwebui_settings: { server_urls: {} },
}));
vi.mock('../providers/local-embeddings.js', () => ({ embedLocal: mocks.embedLocal }));
vi.mock('../backends/backend-manager.js', () => ({ getBackend: async () => mocks.backend,
    invalidateBackendHealth: vi.fn(), recordQuery: vi.fn(), recordInsert: vi.fn(), recordDelete: vi.fn(), recordError: vi.fn() }));
import { StandardBackend } from '../backends/standard.js';
import { extension_settings } from '../../../../extensions.js';
import { textgenerationwebui_settings } from '../../../../textgen-settings.js';
import { setCollectionMeta } from '../core/collection-metadata.js';
import { getSavedHashes, insertVectorItems, deleteVectorItems, updateChunkMetadata, updateChunkText, queryCollection, queryMultipleCollections, purgeVectorIndex } from '../core/core-vector-api.js';
import { indexLexicalItems, purgeAllLexicalIndexes } from '../core/lexical-index.js';
import { resolveCollectionSettings } from '../core/collection-runtime.js';
import { collectionStorageKey } from '../core/collection-portability.js';
import { profile, fingerprint, probes } from './embedding-fixtures.js';

const key = 'standard:koboldcpp:old';
const locator = { backend: 'standard', source: 'koboldcpp', model: 'physical-model', collectionId: 'old' };
const globalSettings = { source: 'openai', vector_backend: 'qdrant' };
beforeEach(() => {
    vi.clearAllMocks(); purgeAllLexicalIndexes();
    extension_settings.vecthare = { collections: {} };
    textgenerationwebui_settings.server_urls = {};
    setCollectionMeta(key, { storageLocator: locator, embeddingConnection: profile(), embedding: { fingerprint: fingerprint(), probes, compatibility: 'compatible' } });
    mocks.embedLocal.mockImplementation(async texts => ({ vectors: texts.map(() => [0.5, 1]), model: 'nomic' }));
});
describe('operations after per-collection reassignment', () => {
    it('routes count/hash, query, insert, delete, metadata and purge to the original locator', async () => {
        await getSavedHashes(key, globalSettings);
        await queryCollection(key, 'needle', 5, globalSettings);
        await insertVectorItems(key, [{ hash: 8, text: 'new key' }], globalSettings);
        await deleteVectorItems(key, [8], globalSettings);
        await updateChunkMetadata(key, 7, { enabled: false }, globalSettings);
        await purgeVectorIndex(key, globalSettings);
        const checks = [[mocks.backend.getSavedHashes, 1], [mocks.backend.queryCollection, 3], [mocks.backend.insertVectorItems, 2], [mocks.backend.deleteVectorItems, 2], [mocks.backend.updateChunkMetadata, 3], [mocks.backend.purgeVectorIndex, 1]];
        for (const [fn, index] of checks) {
            expect(fn.mock.calls[0][0]).toBe('old');
            expect(fn.mock.calls[0][index]).toMatchObject({ vector_backend: 'standard', source: 'koboldcpp', model: 'physical-model' });
        }
        expect(mocks.embedLocal.mock.calls[0][1].source).toBe('llamacpp');
        expect(mocks.embedLocal.mock.calls[0][2].mode).toBe('query');
        expect(mocks.embedLocal.mock.calls[1][2].mode).toBe('document');
    });
    it('fixes full metadata hashes lookup using physical source/model/backend', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, total: 1, items: [{ metadata: { hash: 7, text: 'key' } }] }) }));
        vi.stubGlobal('fetch', fetchMock);
        mocks.backend.listChunks = StandardBackend.prototype.listChunks;
        expect((await getSavedHashes(key, globalSettings, true)).metadata[0].hash).toBe(7);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ backend: 'vectra', source: 'koboldcpp', model: 'physical-model', collectionId: 'old' });
        expect(fetchMock).toHaveBeenCalledOnce();
        delete mocks.backend.listChunks;
        vi.unstubAllGlobals();
    });
    it('does not reuse a query vector across mixed embedding profiles', async () => {
        setCollectionMeta('standard:koboldcpp:second', { storageLocator: { ...locator, collectionId: 'second' }, embeddingConnection: profile({ model: 'other', fingerprint: fingerprint({ artifact: 'other' }) }), embedding: { fingerprint: fingerprint({ artifact: 'other' }), probes, compatibility: 'compatible' } });
        const result = await queryMultipleCollections([key, 'standard:koboldcpp:second'], 'needle', 5, 0, globalSettings);
        expect(Object.keys(result)).toEqual([key, 'standard:koboldcpp:second']);
        expect(mocks.embedLocal).toHaveBeenCalledTimes(2);
        expect(mocks.backend.queryMultipleCollections.mock.calls.map(c => c[0])).toEqual([['old'], ['second']]);
        expect(mocks.embedLocal.mock.calls.map(c => c[1].model)).toEqual(['synthetic-nomic', 'other']);
    });
    it('shares a vector only for matching profiles while preserving each collection ID', async () => {
        setCollectionMeta('standard:koboldcpp:second', { storageLocator: { ...locator, collectionId: 'second' }, embeddingConnection: profile(), embedding: { fingerprint: fingerprint(), probes, compatibility: 'compatible' } });
        await queryMultipleCollections([key, 'standard:koboldcpp:second'], 'needle', 5, 0, globalSettings);
        expect(mocks.embedLocal).toHaveBeenCalledOnce();
        expect(mocks.backend.queryMultipleCollections.mock.calls[0][0]).toEqual(['old', 'second']);
    });
    it('does not fall back to remote/global inference after a local error', async () => {
        mocks.embedLocal.mockRejectedValueOnce(new Error('local offline'));
        await expect(queryCollection(key, 'private', 5, globalSettings)).rejects.toThrow('local offline');
        expect(mocks.backend.queryCollection).not.toHaveBeenCalled();
    });
    it('blocks edits needing unsupported atomic vector updates before touching text', async () => {
        await expect(updateChunkText(key, 7, 'edited', globalSettings)).rejects.toThrow('atomic');
        expect(mocks.backend.updateChunkText).not.toHaveBeenCalled(); expect(mocks.backend.insertVectorItems).not.toHaveBeenCalled();
    });
    it('uses complete lexical fallback without dense inference and refuses missing coverage', async () => {
        setCollectionMeta(key, { retrievalMode: 'lexical_only' });
        await expect(queryCollection(key, 'key', 5, globalSettings)).rejects.toThrow('incomplete');
        indexLexicalItems(collectionStorageKey('old', { collection_locator: locator }), [{ hash: 7, text: 'key' }]);
        const result = await queryCollection(key, 'key', 5, globalSettings);
        expect(result.hashes).toEqual([7]); expect(result.metadata[0].retrievalMode).toBe('lexical-only');
        expect(mocks.embedLocal).not.toHaveBeenCalled(); expect(mocks.backend.queryCollection).not.toHaveBeenCalled();
    });
    it('client-side hybrid keeps physical namespace and precomputed vector', async () => {
        await queryCollection(key, 'key', 5, { ...globalSettings, hybrid_search_enabled: true });
        expect(mocks.backend.queryCollection.mock.calls[0][3]).toMatchObject({ source: 'koboldcpp', model: 'physical-model' });
        expect(mocks.backend.queryCollection.mock.calls[0][4]).toEqual([0.5, 1]);
    });
});

it('server-generated inserts and queries carry the selected alternate llama.cpp URL', async () => {
    const settings = { source: 'llamacpp', vector_backend: 'qdrant', use_alt_endpoint: true, alt_endpoint_url: 'http://127.0.0.1:8099' };
    await insertVectorItems('new', [{ hash: 8, text: 'synthetic' }], settings);
    expect(mocks.backend.insertVectorItems.mock.calls[0][2].inference_request_args).toMatchObject({ apiUrl: settings.alt_endpoint_url });
    await queryCollection('new', 'synthetic', 5, settings);
    expect(mocks.backend.queryCollection.mock.calls[0][3].inference_request_args).toMatchObject({ apiUrl: settings.alt_endpoint_url });
});
it('missing llama.cpp URL fails before any insert or query', async () => {
    await expect(insertVectorItems('new', [{ hash: 8, text: 'synthetic' }], { source: 'llamacpp' })).rejects.toThrow('Configure');
    expect(mocks.backend.insertVectorItems).not.toHaveBeenCalled();
});

it.each(['qdrant'])('preserves the %s server default without a browser llama.cpp connection', async vector_backend => {
    const settings = { source: 'llamacpp', vector_backend };
    await insertVectorItems('new', [{ hash: 8, text: 'synthetic' }], settings);
    await queryCollection('new', 'synthetic', 5, settings);
    await queryMultipleCollections(['new'], 'synthetic', 5, 0, settings);
    const routedSettings = [
        mocks.backend.insertVectorItems.mock.calls[0][2],
        mocks.backend.queryCollection.mock.calls[0][3],
        mocks.backend.queryMultipleCollections.mock.calls[0][4],
    ];
    for (const routed of routedSettings) {
        expect(routed).toMatchObject({ source: 'llamacpp', vector_backend });
        expect(JSON.parse(JSON.stringify(routed.inference_request_args))).not.toHaveProperty('apiUrl');
    }
    expect(mocks.embedLocal).not.toHaveBeenCalled();
});

it('forwards the configured default llama.cpp URL when it is available', async () => {
    textgenerationwebui_settings.server_urls.llamacpp = 'http://localhost:5001';
    await queryMultipleCollections(['new'], 'synthetic', 5, 0, { source: 'llamacpp', vector_backend: 'qdrant' });
    expect(mocks.backend.queryMultipleCollections.mock.calls[0][4].inference_request_args).toMatchObject({ apiUrl: 'http://localhost:5001' });
});

it('uses the collection storage backend when deciding whether server defaults are supported', async () => {
    const settings = { source: 'llamacpp', vector_backend: 'standard',
        collection_locator: { backend: 'qdrant', source: 'llamacpp', collectionId: 'new' } };
    await queryCollection('new', 'synthetic', 5, settings);
    expect(mocks.backend.queryCollection.mock.calls[0][3].vector_backend).toBe('qdrant');
});

it('rejects an empty explicit llama.cpp endpoint instead of using the server default', async () => {
    const settings = { source: 'llamacpp', vector_backend: 'qdrant', use_alt_endpoint: true, alt_endpoint_url: '' };
    await expect(insertVectorItems('new', [{ hash: 8, text: 'synthetic' }], settings)).rejects.toThrow('Configure');
    await expect(queryCollection('new', 'synthetic', 5, settings)).rejects.toThrow('Configure');
    await expect(queryMultipleCollections(['new'], 'synthetic', 5, 0, settings)).rejects.toThrow('Configure');
    expect(mocks.backend.insertVectorItems).not.toHaveBeenCalled();
    expect(mocks.backend.queryCollection).not.toHaveBeenCalled();
    expect(mocks.backend.queryMultipleCollections).not.toHaveBeenCalled();
});

it('client profiles use their own endpoint without requiring a global llama.cpp URL', async () => {
    await queryCollection('new', 'synthetic', 5, { source: 'llamacpp', local_embedding_profile: profile(), vector_backend: 'qdrant' });
    expect(mocks.embedLocal.mock.calls[0][1].endpoint).toBe('http://localhost:8080');
    expect(mocks.backend.queryCollection.mock.calls[0][4]).toEqual([0.5, 1]);
});

it('shares one dense batch and one query embedding for client-side hybrid fusion', async () => {
    setCollectionMeta('standard:koboldcpp:second', {
        storageLocator: { ...locator, collectionId: 'second' }, embeddingConnection: profile(),
        embedding: { fingerprint: fingerprint(), probes, compatibility: 'compatible' },
    });
    const ids = [key, 'standard:koboldcpp:second'];
    const result = await queryMultipleCollections(ids, 'key', 5, 0, { ...globalSettings, hybrid_search_enabled: true });
    expect(mocks.embedLocal).toHaveBeenCalledOnce();
    expect(mocks.backend.queryMultipleCollections).toHaveBeenCalledOnce();
    expect(mocks.backend.queryMultipleCollections.mock.calls[0]).toMatchObject([['old', 'second'], 'key', 15, 0, expect.any(Object), [0.5, 1]]);
    expect(mocks.backend.queryCollection).not.toHaveBeenCalled();
    for (const id of ids) expect(result[id].hashes).toEqual([7]);
});

it('keeps successes when one embedding profile has an invalid endpoint', async () => {
    const invalid = 'standard:llamacpp:unavailable';
    const valid = 'standard:openrouter:port';
    const result = await queryMultipleCollections([invalid, valid], 'synthetic', 4, 0,
        { source: 'transformers', openrouter_model: 'synthetic-router' });
    expect(result[invalid].error).toContain('Configure');
    expect(result[valid].hashes).toEqual([7]);
    expect(mocks.backend.queryMultipleCollections.mock.calls[0][4].collection_locator.model).toBe('synthetic-router');
});

it('batches local writes within the provider cap and respects a smaller configured batch', async () => {
    const items = Array.from({ length: 35 }, (_, hash) => ({ text: 'row ' + hash, hash }));
    await insertVectorItems('local', items, { source: 'transformers', insert_batch_size: 50 });
    expect(mocks.backend.insertVectorItems.mock.calls.map(call => call[1].length)).toEqual([16, 16, 3]);
    mocks.backend.insertVectorItems.mockClear();
    await insertVectorItems('local', items.slice(0, 4), { source: 'transformers', insert_batch_size: 2 });
    expect(mocks.backend.insertVectorItems.mock.calls.map(call => call[1].length)).toEqual([2, 2]);
});

it('rejects a text edit before calling a legacy server that would change the hash', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ features: ['filesystem-discovery'] })));
    try {
        await expect(updateChunkText('local', 8, 'edited', { source: 'transformers' })).rejects.toThrow('3.3');
        expect(mocks.backend.updateChunkText).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});

it('keeps the same model-specific lexical key before and after registration', () => {
    const settings = { vector_backend: 'standard', source: 'ollama', ollama_model: 'local-v1' };
    const first = resolveCollectionSettings('port', settings);
    extension_settings.vecthare.vecthare_collection_registry = ['standard:ollama:port'];
    const registered = resolveCollectionSettings('port', settings);
    expect(collectionStorageKey('port', first)).toBe(collectionStorageKey('port', registered));
    expect(first.model).toBe('local-v1');
    expect(resolveCollectionSettings('openrouter:port', { ...settings, openrouter_model: 'other' }).source).toBe('openrouter');
});
