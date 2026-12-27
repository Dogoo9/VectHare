import { getBackend } from '../backends/backend-manager.js';
import { storageSettings } from './collection-portability.js';

/** Storage-only enumeration: initialization must not call an inference service. */
export async function getStorageHashes(id, settings, includeMetadata = false) {
    const routed = { ...storageSettings(settings), _storageReadOnly: true };
    const backend = await getBackend(routed);
    // Adapter implementations without pagination have a complete native hash list.
    if (!backend.listChunks) return backend.getSavedHashes(id, routed);
    const hashes = [];
    const metadata = [];
    let total;
    let cursor;
    let hashesOnly = !includeMetadata;
    while (total === undefined || hashes.length < total) {
        settings.embedding_signal?.throwIfAborted();
        const data = await backend.listChunks(id, routed, {
            offset: hashes.length, limit: 500, hashesOnly, ...(cursor != null && { cursor }),
        });
        cursor = data?.nextCursor;
        hashesOnly ||= data?.hashesOnly === true;
        if (!Array.isArray(data?.items) || !Number.isInteger(data.total) || data.total < 0) throw new Error('Storage did not provide a complete chunk count.');
        if (total !== undefined && total !== data.total) throw new Error('Collection changed during storage enumeration. Retry the snapshot.');
        total = data.total;
        if (!data.items.length && hashes.length < total) throw new Error('Storage hash enumeration is incomplete.');
        // Keep hashes and metadata in the same order, even on unordered stores.
        for (const row of data.items) {
            const hash = row.hash ?? row.metadata?.hash;
            hashes.push(hash);
            if (!hashesOnly) metadata.push({ ...row.metadata, hash, text: row.text ?? row.metadata?.text, index: row.index ?? row.metadata?.index });
        }
    }
    if (hashes.length !== total || hashes.some(h => h == null) || new Set(hashes.map(String)).size !== hashes.length) throw new Error('Storage has duplicate or incomplete stable identifiers.');
    return hashesOnly ? hashes : { hashes, metadata };
}
