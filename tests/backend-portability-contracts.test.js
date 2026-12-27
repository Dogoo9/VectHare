import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { StandardBackend } from '../backends/standard.js';
import { QdrantBackend } from '../backends/qdrant.js';
const settings = { source: 'koboldcpp', collection_locator: { source: 'koboldcpp', model: 'physical-nomic' } };
let fetchMock;
beforeEach(() => { fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, results: [], items: [], total: 0 }) })); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());
it.each([StandardBackend, QdrantBackend])('%s carries physical model and client query vectors to supported plugin APIs', async Backend => {
    const backend = new Backend(); backend.pluginAvailable = true;
    await backend.queryCollection('old', 'private', 5, settings, [1, 0]);
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload).toMatchObject({ source: 'koboldcpp', model: 'physical-nomic', queryVector: [1, 0] });
});
it('native llama.cpp does not silently ignore client vectors and invoke server inference', async () => {
    const backend = new StandardBackend();
    await expect(backend.queryCollection('old', 'private', 5, { source: 'llamacpp' }, [1, 0])).rejects.toThrow('does not accept');
    expect(fetchMock).not.toHaveBeenCalled();
});
it('plugin purge is scoped to the precise storage locator', async () => {
    const backend = new StandardBackend(); backend.pluginAvailable = true;
    await backend.purgeVectorIndex('old', settings);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/plugins/similharity/chunks/purge');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ collectionId: 'old', source: 'koboldcpp', model: 'physical-nomic' });
});
it('precomputed Qdrant documents preserve original text instead of adding keyword strings', async () => {
    await new QdrantBackend().insertVectorItems('old', [{ hash: 7, text: 'key', vector: [1, 0], keywords: ['garden'], metadata: { timestamp: 55 } }], settings);
    const item = JSON.parse(fetchMock.mock.calls[0][1].body).items[0];
    expect(item.text).toBe('key'); expect(item.metadata.timestamp).toBe(55);
});

it('Qdrant insertion forwards the selected llama.cpp URL instead of falling back to plugin localhost:8080', async () => {
    await new QdrantBackend().insertVectorItems('new', [{ hash: 7, text: 'synthetic' }], { source: 'llamacpp', inference_request_args: { apiUrl: 'http://127.0.0.1:8099' } });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ source: 'llamacpp', apiUrl: 'http://127.0.0.1:8099' });
});

it('sends task prefixes and extracted keywords only on the matching plugin requests', async () => {
    const backend = new QdrantBackend();
    const prefixed = { ...settings, inference_request_args: {}, embedding_query_prefix: 'Q: ', embedding_document_prefix: 'D: ' };
    await backend.queryCollection('c', 'text', 5, prefixed);
    await backend.hybridQuery('c', 'text', 5, prefixed, { keywords: ['alice'], textWeight: 0.3 });
    await backend.insertVectorItems('c', [{ hash: 1, text: 'doc' }], prefixed);
    await backend.updateChunkText('c', 1, 'new', prefixed);
    await backend.deleteVectorItems('c', [1], prefixed);
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(call[1].body));
    expect(bodies.map(body => body.embeddingPrefix)).toEqual(['Q: ', 'Q: ', 'D: ', 'D: ', undefined]);
    expect(bodies[1]).toMatchObject({ keywords: ['alice'], hybridOptions: { textWeight: 0.3 } });
});

it('keeps native metadata aligned with its filtered hashes and respects explicit zero scores', async () => {
    const backend = new StandardBackend();
    const row = { hashes: [8, 9, 10], metadata: [{ hash: 8, text: 'ok' }, { hash: 9, score: 0 }] };
    fetchMock.mockResolvedValueOnce(Response.json(row)).mockResolvedValueOnce(Response.json({ port: row }));
    const single = await backend.queryCollection('port', 'home', 3, { score_threshold: 0.42 });
    expect(single.hashes).toEqual([8, 9]);
    expect(single.metadata[0]).toMatchObject({ score: 0.42, scoreUnavailable: true });
    expect(single.metadata[1]).toEqual({ hash: 9, score: 0 });
    const multi = await backend.queryMultipleCollections(['port'], 'home', 3, 0, { native_score_threshold: 0.42 });
    expect(multi.port).toEqual(single);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).threshold).toBe(0.42);
});

it('forwards alternative endpoints, prefixes and cancellation to Similharity for Vectra', async () => {
    const backend = new StandardBackend();
    backend.pluginAvailable = true;
    const controller = new AbortController();
    const profile = {
        source: 'llamacpp', use_alt_endpoint: true, alt_endpoint_url: 'http://llama.invalid/embedding',
        embedding_signal: controller.signal, embedding_query_prefix: 'Q: ', embedding_document_prefix: 'D: ',
    };
    await backend.insertVectorItems('doc', [{ hash: 7, text: 'doc' }], profile);
    await backend.queryCollection('doc', 'query', 1, profile);
    await backend.updateChunkText('doc', 7, 'edited', profile);
    const bodies = fetchMock.mock.calls.map(([, options]) => {
        expect(options.signal).toBe(controller.signal);
        const body = JSON.parse(options.body);
        expect(body.apiUrl).toBe(profile.alt_endpoint_url);
        return body;
    });
    expect(bodies.map(body => body.embeddingPrefix)).toEqual(['D: ', 'Q: ', 'D: ']);
    expect(bodies[2].preserveHash).toBe(true);
});

it('batches isolated Qdrant tenants, preserving target order, identifiers and partial failures', async () => {
    const backend = new QdrantBackend();
    fetchMock.mockResolvedValueOnce(Response.json({ results: [
        { results: [{ hash: 1, text: 'Mara', score: 0.9 }] }, { error: 'missing' },
    ] }));
    const hits = await backend.queryMultipleCollections(['old', 'openai:chapter', 'old'], 'Mara', 3, 0,
        { ...settings, _collectionResolved: true, qdrant_multitenancy: true }, [1, 2]);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [path, options] = fetchMock.mock.calls[0];
    expect(path).toMatch(/\/chunks\/query-multi$/);
    const request = JSON.parse(options.body);
    expect(request.queryVector).toEqual([1, 2]);
    expect(request.targets.map(item => item.filters.sourceId)).toEqual(['old', 'openai:chapter']);
    expect(request.targets[0].collectionId).toBe(request.targets[1].collectionId);
    expect(hits.old.hashes).toEqual([1]);
    expect(hits['openai:chapter']).toEqual({ hashes: [], metadata: [], error: 'missing' });
});

it('learns to use single queries on older plugin releases', async () => {
    const backend = new StandardBackend();
    backend.pluginAvailable = true;
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    for (let i = 0; i < 2; i++) {
        const hits = await backend.queryMultipleCollections(['a', 'b'], 'home', 2, 0, { source: 'transformers' });
        expect(Object.keys(hits).sort()).toEqual(['a', 'b']);
    }
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/query-multi'))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/query'))).toHaveLength(4);
});

it('rediscovers Similharity after a restart without reloading the tab', async () => {
    const backend = new StandardBackend();
    vi.useFakeTimers();
    try {
        fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
        await backend.initialize({});
        expect(backend.pluginAvailable).toBe(false);
        vi.advanceTimersByTime(61000);
        expect(await backend.healthCheck()).toBe(true);
        expect(backend.pluginAvailable).toBe(true);
        expect(fetchMock.mock.calls.filter(([path]) => path.endsWith('/health'))).toHaveLength(2);
    } finally {
        vi.useRealTimers();
    }
});
