// Summaryception owns the text and the injection budget. VectHare owns
// provider routing, vector storage, scoring and collection cleanup.
import { getCurrentChatId, chat_metadata } from '../../../../../script.js';
import { getStringHash } from '../../../../utils.js';
import { modelFromSettings } from '../backends/similharity-backend.js';
import { COLLECTION_PREFIXES } from './collection-ids.js';
import { currentChatOwner } from './chat-cleanup.js';
import { getCollectionMeta, setCollectionMeta } from './collection-metadata.js';
import { registerCollection, deleteCollection } from './collection-loader.js';
import { embeddingBatchSize, getSavedHashes, insertVectorItems, deleteVectorItems, queryCollection } from './core-vector-api.js';

const pending = new Map();

// Serialize reconciliation and removal, including a purge requested mid-batch.
function enqueue(key, action) {
    const work = (pending.get(key) || Promise.resolve()).catch(() => {}).then(action);
    pending.set(key, work);
    return work.finally(() => {
        if (pending.get(key) === work) pending.delete(key);
    });
}

function records(snippets) {
    const items = new Map();
    for (const { id, text } of snippets) {
        if (!id || !text?.trim()) continue;
        const hash = getStringHash(JSON.stringify([id, text]));
        if (items.has(String(hash))) throw new Error('Conflicting summary identifiers.');
        items.set(String(hash), { id, hash, text });
    }
    return items;
}

export function openSummaryIndex(settings, bankKey) {
    const chatId = getCurrentChatId();
    if (!chatId || !bankKey) return null;
    const chatOwner = currentChatOwner();
    const backend = settings.vector_backend || 'standard';
    const source = settings.source || 'transformers';
    const model = modelFromSettings(settings);
    const identity = JSON.stringify([chatOwner, chatId, chat_metadata?.integrity, bankKey, backend, source, model,
        settings.use_alt_endpoint && settings.alt_endpoint_url, backend === 'qdrant' && [
            settings.qdrant_host, settings.qdrant_port, settings.qdrant_url, settings.qdrant_multitenancy,
        ]]);
    const id = COLLECTION_PREFIXES.SUMMARY_INDEX + getStringHash(identity).toString(36);
    const key = `${backend}:${source}:${id}`;
    const locator = { backend, source, model, collectionId: id };
    const routed = { ...settings, collection_locator: locator };
    const configure = active => setCollectionMeta(key, {
        enabled: false, summaryRecall: active, chatId, chatOwner, storageLocator: locator,
        displayName: 'Summaryception · ' + chatId,
    });
    const remove = () => {
        configure(false);
        return enqueue(key, async () => {
            const result = await deleteCollection(id, routed, key);
            if (!result.success) throw new Error('Summary index removal failed.');
        });
    };

    return {
        id, backend, source, model, remove,
        get enabled() { return getCollectionMeta(key).summaryRecall === true; },
        get managed() { return typeof getCollectionMeta(key).summaryRecall === 'boolean'; },
        enable() { configure(true); },
        sync(snippets, signal, progress) {
            if (!this.enabled) throw new Error('Summary recall is disabled.');
            const items = records(snippets);
            return enqueue(key, async () => {
                signal?.throwIfAborted();
                const options = { ...routed, embedding_signal: signal };
                const hashes = await getSavedHashes(key, options);
                signal?.throwIfAborted();
                const existing = new Set(hashes.map(String));
                const missing = [...items.values()].filter(item => !existing.has(String(item.hash)));
                const stale = hashes.filter(hash => !items.has(String(hash)));
                let done = items.size - missing.length;
                progress?.(done, items.size);
                if (missing.length) registerCollection(key);
                const batch = embeddingBatchSize(settings, 16);
                for (let i = 0; i < missing.length; i += batch) {
                    signal?.throwIfAborted();
                    const rows = missing.slice(i, i + batch).map(({ hash, text }) => ({ hash, text }));
                    await insertVectorItems(key, rows, options);
                    done += rows.length;
                    progress?.(done, items.size);
                }
                // A failed replacement must leave the previous index intact.
                signal?.throwIfAborted();
                if (stale.length && this.enabled) await deleteVectorItems(key, stale, options);
            });
        },
        async search(snippets, query, signal) {
            if (!this.enabled) throw new Error('Summary recall is disabled.');
            const items = records(snippets);
            if (!items.size || !query.trim()) return [];
            const results = await queryCollection(key, query, 10, { ...routed, embedding_signal: signal });
            signal?.throwIfAborted();
            if (!this.enabled) return [];
            const matches = new Set();
            for (const [i, hash] of results.hashes.entries()) {
                const item = items.get(String(hash));
                const meta = results.metadata[i];
                // Neither stale vectors nor backend-supplied text are authoritative.
                // Native ST filters by threshold on the server and omits scores.
                if (!item || meta?.text !== item.text) continue;
                if (Number.isFinite(meta.score) && meta.score < (settings.score_threshold ?? 0)) continue;
                matches.add(item.id);
            }
            return [...matches];
        },
    };
}
