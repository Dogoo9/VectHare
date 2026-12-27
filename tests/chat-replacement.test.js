import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
    context: { chatId: 'first', name2: 'Mara', chat: [] },
    key: 'qdrant:ollama:vecthare_chat_mara_first',
    list: vi.fn(), insert: vi.fn(), remove: vi.fn(), save: vi.fn(), register: vi.fn(),
}));
vi.mock('../core/../../../../extensions.js', () => ({
    getContext: () => f.context,
    extension_settings: { vecthare: {
        vector_backend: 'standard', source: 'transformers', ollama_model: 'local',
        collections: {}, vecthare_collection_registry: [f.key, 'standard:transformers:vecthare_chat_mara_first'],
    } },
}));
vi.mock('../core/core-vector-api.js', () => ({
    insertVectorItems: f.insert, getSavedHashes: f.list, deleteVectorItems: f.remove,
}));
vi.mock('../core/collection-loader.js', () => ({ registerCollection: f.register, chatSyncTarget: () => f.key }));
vi.mock('../core/collection-metadata.js', () => ({ setCollectionMeta: f.save, getDefaultDecayForType: () => ({}) }));
vi.mock('../ui/progress-tracker.js', () => ({ progressTracker: new Proxy({}, { get: () => vi.fn() }) }));
vi.mock('../core/text-cleaning.js', () => ({
    cleanText: text => text, cleanMessages: messages => messages.map(m => ({ ...m, mes: m.mes.replace('*', '') })),
}));

import { vectorizeContent } from '../core/content-vectorization.js';
import { getStringHash } from '../core/../../../../utils.js';

const run = (confirmReplace = async () => true) => vectorizeContent({
    contentType: 'chat', source: { type: 'current', id: 'first', content: f.context.chat },
    settings: { strategy: 'per_message', keywordLevel: 'off' }, confirmReplace,
});

describe('Replace All for chat content', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        f.context.chatId = 'first';
        f.context.chat = [{ mes: 'retained' }, { mes: 'secret', is_hidden: true }, { mes: 'new*' }, { mes: 'new*' }];
        f.list.mockResolvedValue([7, String(getStringHash('retained'))]);
    });

    it('writes only missing hashes to the selected namespace and verifies before cleanup', async () => {
        f.list.mockResolvedValueOnce([7, String(getStringHash('retained'))])
            .mockResolvedValueOnce([7, 9, getStringHash('retained'), getStringHash('new*')]);
        const confirm = vi.fn(async () => true);
        expect(await run(confirm)).toMatchObject({ success: true, chunkCount: 2 });
        expect(confirm).toHaveBeenCalledWith(2, f.key);
        const [id, chunks, settings] = f.insert.mock.calls[0];
        expect(chunks).toEqual([expect.objectContaining({ text: 'new', hash: getStringHash('new*') })]);
        expect(id).toBe('vecthare_chat_mara_first');
        expect(settings.collection_locator).toEqual({ collectionId: id, source: 'ollama', backend: 'qdrant', model: 'local' });
        expect(f.list.mock.calls.every(([key, opts]) => id === key && opts === settings)).toBe(true);
        expect(f.remove).toHaveBeenCalledWith(id, [7], settings);
        expect(f.remove.mock.invocationCallOrder[0]).toBeGreaterThan(f.list.mock.invocationCallOrder[1]);
        expect(f.save).toHaveBeenCalledWith(f.key, expect.any(Object));
        expect(f.register).toHaveBeenCalledWith(f.key);
    });

    it.each(['read', 'insert', 'verification', 'switch', 'edit'])('retains old data after %s failure', async mode => {
        if (mode === 'read') f.list.mockRejectedValueOnce(new Error('offline'));
        if (mode === 'insert') f.insert.mockRejectedValueOnce(new Error('embedding failed'));
        if (mode === 'edit') f.insert.mockImplementationOnce(async () => { f.context.chat[0].mes = 'corrected'; });
        if (mode === 'switch') f.insert.mockImplementationOnce(async () => { f.context.chatId = 'new'; });
        await expect(run()).rejects.toThrow();
        if (mode === 'read') expect(f.insert).not.toHaveBeenCalled();
        expect(f.remove).not.toHaveBeenCalled();
        expect(f.save).not.toHaveBeenCalled();
        expect(f.register).not.toHaveBeenCalled();
    });

    it('leaves storage alone if confirmation is cancelled', async () => {
        await expect(run(async () => false)).resolves.toMatchObject({ cancelled: true });
        expect(f.insert).not.toHaveBeenCalled();
        expect(f.remove).not.toHaveBeenCalled();
    });

    it('never writes an uploaded transcript into the current chat', async () => {
        const result = await vectorizeContent({
            contentType: 'chat', source: { type: 'file', messages: [{ mes: 'other' }] },
            settings: { strategy: 'per_message', keywordLevel: 'off' },
        });
        expect(result.collectionId).toMatch(/^vecthare_chat_import_/);
        expect(f.list).not.toHaveBeenCalled();
        expect(f.remove).not.toHaveBeenCalled();
    });
});
