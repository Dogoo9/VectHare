import { afterEach, expect, it, vi } from 'vitest';
import { browserChunkPages } from '../ui/browser-chunks.js';

const collection = { id: 'story', chunkCount: 1002 };
const settings = {
    collection_locator: { backend: 'qdrant', collectionId: 'story', source: 'transformers', model: 'local' },
    qdrant_multitenancy: true,
};
const page = data => ({ ok: true, json: async () => data });

afterEach(() => vi.unstubAllGlobals());

it.each([0, '04c63cad-a87b-438c-9346-345bc2affdd9', undefined])('loads beyond the first 1000 chunks using cursor %s and preserving scope', async cursor => {
    const fetch = vi.fn()
        .mockResolvedValueOnce(page({ items: Array.from({ length: 1000 }, (_, i) => i), total: 1002, nextCursor: cursor }))
        .mockResolvedValueOnce(page({ items: [1000, 1001], total: 1002, offset: 1000 }));
    vi.stubGlobal('fetch', fetch);
    const chunks = [];
    for await (const batch of browserChunkPages(collection, settings)) chunks.push(...batch);
    expect(chunks).toEqual(Array.from({ length: 1002 }, (_, i) => i));
    const body = JSON.parse(fetch.mock.calls[1][1].body);
    expect(body).toMatchObject({ filters: { sourceId: 'story' }, model: 'local', offset: 1000, includeVectors: false });
    expect(body.cursor).toBe(cursor);
});

it('refuses partial results if the server stops advancing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(page({ items: [], total: 1002 })));
    await expect(browserChunkPages(collection, settings).next()).rejects.toThrow('complete collection');
});

it('cancels requests when the browser closes', async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockResolvedValue(page({ items: [1], total: 1002 }));
    vi.stubGlobal('fetch', fetch);
    const pages = browserChunkPages(collection, settings, controller.signal);
    await pages.next();
    controller.abort();
    expect((await pages.next()).done).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
});
