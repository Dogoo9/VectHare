import { qdrantTarget } from '../backends/qdrant.js';
import { pluginRequest } from '../backends/similharity-backend.js';
import { getCollectionMeta } from '../core/collection-metadata.js';
import { storageSettings } from '../core/collection-portability.js';

export function browserCollectionSettings(collection, settings) {
    const saved = getCollectionMeta(collection.registryKey || collection.id).storageLocator;
    return storageSettings({
        ...settings,
        collection_locator: saved || {
            collectionId: collection.id,
            backend: collection.backend,
            source: collection.source,
            model: collection.model ?? '',
        },
    });
}

// Both the viewer and keyword scan need every page. Vectra uses offsets,
// Qdrant additionally returns an opaque cursor for a single forward scan.
export async function* browserChunkPages(collection, settings, signal) {
    const { backend, collectionId, source, model } = settings.collection_locator;
    const target = backend === 'qdrant' ? qdrantTarget(collectionId, settings) : { collectionId };
    let offset = 0;
    let cursor;
    let total;
    const seen = new Set();
    while (!signal?.aborted) {
        const response = await pluginRequest('/chunks/list', { signal, body: {
            ...target, backend: backend === 'standard' ? 'vectra' : backend,
            source: source || 'transformers', model: model || '', offset,
            limit: 1000, includeVectors: false, cursor,
        } });
        if (!response.ok) throw new Error(`Failed to list chunks: ${response.statusText}`);
        const data = await response.json();
        if (signal?.aborted) return;
        const items = data.items ?? data.chunks ?? data.results;
        const t = globalThis.SillyTavern?.getContext?.().t ?? String.raw;
        total ??= data.total;
        if (!Array.isArray(items) || data.success === false || data.total !== total ||
            (data.offset != null && data.offset !== offset) || (total != null && offset + items.length > total)) {
            throw new Error(t`Could not read the complete collection.`);
        }
        offset += items.length;
        if (items.length) yield items;
        const more = data.hasMore || (total != null && offset < total) || data.nextCursor != null;
        if (!more) return;
        cursor = data.nextCursor ?? undefined;
        if (!items.length || (cursor != null && seen.has(cursor)) || (total == null && cursor == null && offset >= collection.chunkCount)) {
            throw new Error(t`Could not read the complete collection.`);
        }
        if (cursor != null) seen.add(cursor);
    }
}
