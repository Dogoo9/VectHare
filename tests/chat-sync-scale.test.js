import { expect, it, vi } from 'vitest';

const { context, stored, list, insert, progress } = vi.hoisted(() => {
    const stored = new Set();
    return {
        stored, context: { chat: [], name2: 'Mara' },
        list: vi.fn(async () => Array.from(stored)),
        insert: vi.fn(async (_id, items) => items.forEach(item => stored.add(item.hash))),
        progress: { show: vi.fn(), updateEmbeddingProgress: vi.fn(), updateCurrentItem: vi.fn(), updateProgress: vi.fn(), updateChunks: vi.fn(), complete: vi.fn(), addError: vi.fn() },
    };
});

vi.mock('../core/../../../../extensions.js', () => ({
    extension_settings: { vecthare: { collections: {}, vecthare_collection_registry: [] } }, getContext: () => context,
}));
vi.mock('../core/core-vector-api.js', () => ({ getSavedHashes: list, insertVectorItems: insert, queryMultipleCollections: vi.fn() }));
vi.mock('../backends/backend-manager.js', () => ({ isBackendAvailable: () => true }));
vi.mock('../ui/progress-tracker.js', () => ({ progressTracker: progress }));
import { vectorizeAll } from '../core/chat-vectorization.js';

const settings = { source: 'openai', vector_backend: 'standard', chunking_strategy: 'per_message', keyword_extraction_level: 'balanced' };
it('indexes a whole chat using one storage snapshot', async () => {
    vi.stubGlobal('toastr', { success: vi.fn(), info: vi.fn(), error: vi.fn() });
    context.chat = Array.from({ length: 1000 }, (_, i) => ({ mes: `At North Quay, the lighthouse keeper handed Mara the compass. Record ${i}.` }));
    const start = performance.now();
    await vectorizeAll(settings, 5);
    const elapsed = performance.now() - start;
    console.log('Synthetic chat sync', { elapsed, reads: list.mock.calls.length, writes: insert.mock.calls.length, unique: stored.size });
    expect(stored.size).toBe(1000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledTimes(200);
    expect(progress.complete).toHaveBeenCalledWith(true, expect.any(String));
    expect(progress.complete).toHaveBeenCalledTimes(1);
    expect(toastr.error).not.toHaveBeenCalled();
    list.mockResolvedValueOnce(Array.from(stored, String));
    await vectorizeAll(settings, 5);
    expect(insert).toHaveBeenCalledTimes(200);
    expect(progress.complete).toHaveBeenLastCalledWith(true, expect.any(String));
    vi.unstubAllGlobals();
});
