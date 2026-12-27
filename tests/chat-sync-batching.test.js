import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insertVectorItems, context } = vi.hoisted(() => ({
    insertVectorItems: vi.fn(),
    context: { chat: [], name2: 'Alice', characterId: 0, characters: [{ avatar: 'alice.png' }] },
}));

vi.mock('../backends/backend-manager.js', () => ({ isBackendAvailable: vi.fn(() => true) }));
vi.mock('../core/../../../../extensions.js', () => ({
    extension_settings: { vecthare: { collections: {}, vecthare_collection_registry: [] } },
    getContext: () => context,
}));
vi.mock('../core/core-vector-api.js', () => ({
    getSavedHashes: vi.fn(async () => []),
    insertVectorItems,
    queryMultipleCollections: vi.fn(),
    deleteVectorItems: vi.fn(),
    purgeVectorIndex: vi.fn(),
}));
vi.mock('../core/collection-metadata.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isCollectionAutoSyncEnabled: () => true,
}));

import { getSavedHashes } from '../core/core-vector-api.js';
import { synchronizeChat } from '../core/chat-vectorization.js';

const settings = { vector_backend: 'standard', source: 'openai', chunking_strategy: 'per_message', keyword_extraction_level: 'off' };

describe('synchronizeChat batching', () => {
    beforeEach(() => {
        insertVectorItems.mockReset();
        context.chat = ['one', 'two', 'three'].map(mes => ({ mes, is_user: false }));
    });

    it('inserts a whole batch with a single call', async () => {
        const result = await synchronizeChat(settings, 2);
        expect(insertVectorItems).toHaveBeenCalledTimes(1);
        expect(insertVectorItems.mock.calls[0][1].map(item => item.text)).toEqual(['one', 'two']);
        expect(result).toMatchObject({ remaining: 1, messagesProcessed: 2, chunksCreated: 2, itemsFailed: 0 });
    });

    it('falls back to per-item inserts when the batch fails', async () => {
        insertVectorItems
            .mockRejectedValueOnce(new Error('batch failed'))
            .mockResolvedValueOnce()
            .mockRejectedValueOnce(new Error('bad item'));
        const result = await synchronizeChat(settings, 2);
        expect(insertVectorItems).toHaveBeenCalledTimes(3);
        expect(result).toMatchObject({ messagesProcessed: 2, chunksCreated: 1, itemsFailed: 1 });
    });

    it('skips hidden, tool and duplicate messages and reconciles a partial write only once', async () => {
        context.chat.push({ mes: 'two' }, { mes: 'hidden', is_hidden: true }, { mes: 'tool', extra: { tool_invocations: [] } });
        insertVectorItems.mockImplementationOnce(async (_id, items) => {
            getSavedHashes.mockResolvedValueOnce([String(items[0].hash)]);
            throw new Error('server closed after first item');
        });
        expect(await synchronizeChat(settings, 2, false, true)).toMatchObject({ remaining: 0, chunksCreated: 3, itemsFailed: 0 });
        expect(insertVectorItems.mock.calls.map(call => call[1].map(item => item.text))).toEqual([['one', 'two'], ['two'], ['three']]);
    });

    it('stops at a chat change and releases the lock for the next run', async () => {
        insertVectorItems.mockImplementationOnce(async () => { context.chat = [{ mes: 'new' }]; });
        expect((await synchronizeChat(settings, 1, false, true)).remaining).toBe(-1);
        expect((await synchronizeChat(settings, 1, false, true)).chunksCreated).toBe(1);
        expect(insertVectorItems.mock.calls.map(call => call[1][0].text)).toEqual(['one', 'new']);
    });

    it('stops retrying if an entire batch fails', async () => {
        insertVectorItems.mockRejectedValue(new Error('offline'));
        await expect(synchronizeChat(settings, 2, false, true)).rejects.toThrow('offline');
        expect(insertVectorItems).toHaveBeenCalledTimes(3);
    });
});

it('syncs only the selected registry key without registering a nested prefix', async () => {
    const { getChatCollectionId } = await import('../core/chat-vectorization.js');
    const { getCollectionRegistry, registerCollection, rememberChatSyncTarget } = await import('../core/collection-loader.js');
    const id = getChatCollectionId();
    const selected = 'qdrant:ollama:' + id;
    registerCollection('standard:openai:' + id);
    registerCollection(selected);
    rememberChatSyncTarget(id, { registryKey: selected, collectionId: id, source: 'ollama', backend: 'qdrant', model: 'port' });
    insertVectorItems.mockReset();
    context.chat = [{ mes: 'at the lighthouse' }];
    await synchronizeChat(settings, 1);
    expect(insertVectorItems.mock.calls[0][0]).toBe(selected);
    expect(insertVectorItems.mock.calls[0][2].collection_locator).toMatchObject({ backend: 'qdrant', source: 'ollama', model: 'port', collectionId: id });
    expect(getCollectionRegistry().some(key => key.includes('qdrant:ollama:qdrant:'))).toBe(false);
});
