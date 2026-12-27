/**
 * Similharity Server Plugin
 *
 * Unified vector database backend for VectHare extension.
 * Supports two backends: Vectra (file-based) and Qdrant
 *
 * All chunk operations go through unified /chunks/* endpoints.
 * Backend is specified via `backend` parameter in request body.
 *
 * @version 3.3.0
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import sanitize from 'sanitize-filename';
import { countIndexItems, getIndex, indexPath, modifyIndex, purgeIndexes } from './vectra-index.js';
import defaultBackend, { isValidQdrantName, QdrantBackend, SHARED_COLLECTION } from './qdrant-backend.js';

// Keep connection changes local to the SillyTavern account. A failed or
// superseded initialization cannot redirect an in-flight request.
const connections = new Map();
const initializing = new Map();

function userKey(req) {
    return req.user?.directories?.root || req.user?.directories?.vectors;
}

function backendFor(req) {
    return connections.get(userKey(req)) ?? defaultBackend;
}

async function initializeBackend(req, config) {
    const key = userKey(req);
    if (!key) throw new Error('Missing user directories.');
    const client = new QdrantBackend();
    initializing.set(key, client);
    try {
        await client.initialize(config);
        if (initializing.get(key) !== client) throw new Error('Connection settings changed.');
        connections.set(key, client);
    } finally {
        if (initializing.get(key) === client) initializing.delete(key);
    }
}

function validVector(vector) {
    return Array.isArray(vector) && vector.length > 0 && vector.every(Number.isFinite);
}

function checkDimensions(expected, actual) {
    if (expected && expected.length !== actual?.length) throw new Error('Embedding dimensions do not match the index.');
}

async function embedItems(items, source, model, directories, req) {
    const unique = [...new Map(items.map(item => [String(item.hash), item])).values()];
    const missing = unique.filter(item => !item.vector);
    const vectors = missing.length ? await getVectorsForSource(source, missing.map(item => item.text), model, directories, req) : [];
    let index = 0;
    const rows = unique.map(item => item.vector ? item : { ...item, vector: vectors[index++] });
    for (const item of rows) checkDimensions(rows[0].vector, item.vector);
    return rows;
}

const pluginName = 'similharity';
const pluginVersion = '3.3.0';
const SUPPORTED_BACKENDS = new Set(['vectra', 'standard', 'qdrant']);
const KEYWORD_STOPWORDS = new Set([
    'about', 'after', 'again', 'all', 'also', 'and', 'any', 'are', 'because', 'been', 'before', 'being', 'but', 'can',
    'could', 'did', 'does', 'for', 'from', 'had', 'has', 'have', 'her', 'here', 'him', 'his', 'how', 'into', 'its',
    'just', 'like', 'more', 'most', 'not', 'now', 'off', 'one', 'only', 'other', 'our', 'out', 'over', 'she', 'should',
    'some', 'still', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through',
    'too', 'very', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with', 'would',
    'you', 'your',
]);

function extractSearchKeywords(text) {
    const words = String(text).toLowerCase().match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || [];
    return [...new Set(words.filter(word => word.length > 2 && !KEYWORD_STOPWORDS.has(word)))].slice(0, 10);
}

/**
 * Initialize the plugin
 * @param {import('express').Router} router - Express router for plugin endpoints
 */
export async function init(router) {
    console.log(`[${pluginName}] Initializing v${pluginVersion}...`);

    router.use((req, res, next) => {
        const backend = req.body?.backend ?? req.query?.backend;
        if (backend !== undefined && !SUPPORTED_BACKENDS.has(backend)) {
            return res.status(400).json({ error: `Unsupported backend: ${backend}. Use vectra or qdrant.` });
        }
        // A shared request must never become an unfiltered operation. Older
        // clients supplied a raw Qdrant filter or only the insert metadata.
        const body = req.body;
        const qdrant = backend === 'qdrant' || /^\/chunks\/hybrid-query\/?$/i.test(req.path);
        const collectionId = body?.collectionId ?? req.query?.collectionId;
        if (qdrant && collectionId !== undefined && !isValidQdrantName(collectionId)) {
            return res.status(400).json({ error: 'Invalid Qdrant collection name.' });
        }
        if (qdrant && defaultBackend.isSharedCollection(body?.collectionId)) {
            const legacyFilter = Array.isArray(body.filter?.must)
                ? body.filter.must.find(condition => condition?.key === 'content_type') : null;
            const sourceId = body.filters?.sourceId ?? legacyFilter?.match?.value ?? body.items?.[0]?.metadata?.content_type;
            if (typeof sourceId !== 'string' || !sourceId.trim()
                || (Array.isArray(body.items) && body.items.some(item => item?.metadata?.content_type && item.metadata.content_type !== sourceId))) {
                return res.status(400).json({ error: 'Shared Qdrant requests require one logical collection ID' });
            }
            body.filters = { ...body.filters, sourceId };
        }
        next();
    });

    // ========================================================================
    // BACKEND HANDLER - Routes requests to appropriate backend
    // ========================================================================

    async function getBackendHandler(backend, req) {
        const qdrantBackend = backendFor(req);
        switch (backend) {
            case 'vectra':
            case 'standard':
                return {
                    type: 'vectra',

                    list: async (collectionId, source, model, directories, options = {}) => {
                        const store = await getIndex(directories, collectionId, source, model);
                        const items = await store?.listItems() ?? [];

                        // Apply pagination
                        const offset = options.offset || 0;
                        const limit = options.limit ?? items.length;
                        const paginatedItems = items.slice(offset, offset + limit);

                        return {
                            items: paginatedItems.map(item => options.hashesOnly ? { hash: item.metadata.hash } : ({
                                hash: item.metadata.hash,
                                text: item.metadata.text,
                                index: item.metadata.index,
                                vector: options.includeVectors ? item.vector : undefined,
                                metadata: item.metadata
                            })),
                            total: items.length,
                            offset,
                            limit,
                            hasMore: offset + limit < items.length
                        };
                    },

                    get: async (collectionId, hash, source, model, directories) => {
                        const store = await getIndex(directories, collectionId, source, model);
                        const items = await store?.listItems() ?? [];
                        const item = items.find(i => i.metadata.hash == hash);
                        if (!item) return null;
                        return {
                            hash: item.metadata.hash,
                            text: item.metadata.text,
                            index: item.metadata.index,
                            vector: item.vector,
                            metadata: item.metadata
                        };
                    },

                    insert: async (collectionId, items, source, model, directories, req) => {
                        return modifyIndex(directories, collectionId, source, model, async store => {
                            const itemsWithVectors = await embedItems(items, source, model, directories, req);
                            // Vectra generates a UUID when no ID is supplied. Replace
                            // existing hashes in one update so retries are idempotent.
                            const byHash = new Set(itemsWithVectors.map(item => String(item.hash)));
                            const existing = await store.listItems();
                            checkDimensions(existing[0]?.vector, itemsWithVectors[0]?.vector);
                            await store.beginUpdate();
                            for (const item of existing) {
                                if (byHash.has(String(item.metadata.hash))) await store.deleteItem(item.id);
                            }
                            for (const item of itemsWithVectors) {
                                await store.upsertItem({
                                    vector: item.vector,
                                    metadata: {
                                        ...item.metadata,
                                        hash: item.hash,
                                        text: item.text,
                                        index: item.index ?? item.metadata?.index,
                                    }
                                });
                            }
                            await store.endUpdate();
                        }, true);
                    },

                    updateText: async (collectionId, hash, newText, source, model, directories, req) => {
                        return modifyIndex(directories, collectionId, source, model, async store => {
                            const items = await store?.listItems() ?? [];
                            const item = items.find(i => i.metadata.hash == hash);
                            if (!item) throw new Error('Chunk not found');

                            // Generate new embedding for the new text
                            const newVector = await getEmbeddingForSource(source, newText, model, directories, req);
                            checkDimensions(item.vector, newVector);
                            const newHash = req.body.preserveHash === true ? item.metadata.hash : getStringHash(newText);

                            // Recompute Vectra's cached vector norm in the same update.
                            await store.beginUpdate();
                            await store.deleteItem(item.id);
                            await store.upsertItem({
                                id: item.id,
                                vector: newVector,
                                metadata: {
                                    ...item.metadata,
                                    hash: newHash,
                                    text: newText
                                }
                            });
                            await store.endUpdate();

                            return { oldHash: hash, newHash, text: newText };
                        });
                    },

                    updateMetadata: async (collectionId, hash, metadata, source, model, directories) => {
                        return modifyIndex(directories, collectionId, source, model, async store => {
                            const items = await store?.listItems() ?? [];
                            const item = items.find(i => i.metadata.hash == hash);
                            if (!item) throw new Error('Chunk not found');

                            await store.beginUpdate();
                            await store.upsertItem({
                                id: item.id,
                                vector: item.vector,
                                metadata: {
                                    ...item.metadata,
                                    ...metadata,
                                    hash: item.metadata.hash, // Preserve hash
                                    text: item.metadata.text   // Preserve text
                                }
                            });
                            await store.endUpdate();

                            return { hash, metadata };
                        });
                    },

                    delete: async (collectionId, hashes, source, model, directories) => {
                        return modifyIndex(directories, collectionId, source, model, async store => {
                            const items = await store?.listItems() ?? [];

                            const requested = new Set(hashes.map(String));
                            const matches = items.filter(item => requested.has(String(item.metadata.hash)));
                            if (!matches.length) return 0;
                            await store.beginUpdate();
                            for (const item of matches) await store.deleteItem(item.id);
                            await store.endUpdate();
                            return matches.length;
                        });
                    },

                    query: async (collectionId, queryVector, topK, threshold, source, model, directories, options = {}) => {
                        const store = await getIndex(directories, collectionId, source, model, queryVector);
                        if (!store) return [];
                        const results = await store.queryItems(queryVector, '', topK);
                        return results
                            .filter(r => r.score >= threshold)
                            .map(r => ({
                                hash: r.item.metadata.hash,
                                score: r.score,
                                text: r.item.metadata.text,
                                vector: options.includeVectors ? r.item.vector : undefined,
                                metadata: r.item.metadata
                            }));
                    },

                    purge: (collectionId, source, model, directories) => modifyIndex(directories, collectionId, source, model),

                    stats: async (collectionId, source, model, directories) => {
                        const store = await getIndex(directories, collectionId, source, model);
                        const items = await store?.listItems() ?? [];

                        let totalCharacters = 0;
                        let totalTokens = 0;
                        const sources = {};
                        const messageHashes = new Set();
                        let embeddingDimensions = 0;

                        for (const item of items) {
                            const text = item.metadata.text || '';
                            totalCharacters += text.length;
                            totalTokens += Math.ceil(text.length / 4); // Rough estimate

                            const src = item.metadata.source || 'unknown';
                            sources[src] = (sources[src] || 0) + 1;

                            if (item.metadata.originalMessageHash) {
                                messageHashes.add(item.metadata.originalMessageHash);
                            }

                            if (item.vector && item.vector.length > 0) {
                                embeddingDimensions = item.vector.length;
                            }
                        }

                        // Get file size
                        const storageSize = store ? (await fs.stat(indexPath(directories, collectionId, source, model))).size : 0;

                        return {
                            chunkCount: items.length,
                            totalCharacters,
                            totalTokens,
                            storageSize,
                            embeddingDimensions,
                            avgChunkSize: items.length > 0 ? Math.round(totalCharacters / items.length) : 0,
                            messageCount: messageHashes.size,
                            sources,
                            backend: 'vectra',
                            model: model || '(default)'
                        };
                    }
                };

            case 'qdrant':
                return {
                    type: 'qdrant',

                    list: async (collectionId, source, model, directories, options = {}) => {
                        return qdrantBackend.listPage(collectionId, options.filters || {}, options);
                    },

                    get: async (collectionId, hash, source, model, directories, filters = {}) => {
                        return await qdrantBackend.getItem(collectionId, hash, filters);
                    },

                    insert: async (collectionId, items, source, model, directories, req, filters = {}) => {
                        const itemsWithVectors = await embedItems(items, source, model, directories, req);
                        // Pass source and model for embedding tracking
                        await qdrantBackend.insertVectors(collectionId, itemsWithVectors, {
                            ...filters,
                            embeddingSource: source,
                            embeddingModel: model,
                        });
                    },

                    updateText: async (collectionId, hash, newText, source, model, directories, req, filters = {}) => {
                        const newVector = await getEmbeddingForSource(source, newText, model, directories, req);
                        const updates = { text: newText, vector: newVector };
                        if (req.body.preserveHash !== true) updates.hash = getStringHash(newText);
                        const newHash = await qdrantBackend.updateItem(collectionId, hash, updates, filters);
                        return { oldHash: hash, newHash, text: newText };
                    },

                    updateMetadata: async (collectionId, hash, metadata, source, model, directories, filters = {}) => {
                        await qdrantBackend.updateItemMetadata(collectionId, hash, metadata, filters);
                        return { hash, metadata };
                    },

                    delete: async (collectionId, hashes, source, model, directories, filters = {}) => {
                        await qdrantBackend.deleteVectors(collectionId, hashes, filters);
                        return hashes.length;
                    },

                    query: async (collectionId, queryVector, topK, threshold, source, model, directories, options = {}) => {
                        const results = await qdrantBackend.queryVectors(collectionId, queryVector, topK, threshold, options.filters || {}, options);
                        return results;
                    },

                    purge: async (collectionId, source, model, directories, filters = {}) => {
                        if (Object.keys(filters).length > 0) {
                            await qdrantBackend.purgeCollection(collectionId, filters);
                        } else {
                            await qdrantBackend.purgeAll(collectionId);
                        }
                    },

                    stats: async (collectionId, source, model, directories, filters = {}) => {
                        return await qdrantBackend.getCollectionStats(collectionId, filters);
                    }
                };

            default:
                throw new Error(`Unknown backend: ${backend}`);
        }
    }

    // ========================================================================
    // UTILITY ENDPOINTS
    // ========================================================================

    /**
     * GET /api/plugins/similharity/health
     * Overall plugin health check
     */
    router.get('/health', (req, res) => {
        res.json({
            success: true,
            available: true,
            status: 'ok',
            plugin: pluginName,
            id: pluginName,
            version: pluginVersion,
            backends: ['vectra', 'qdrant'],
            features: ['filesystem-discovery', 'collection-browser', 'vectra-full-metadata', 'qdrant', 'hashes-only', 'query-multi', 'stable-hash-edits']
        });
    });

    /**
     * POST /api/plugins/similharity/open-folder
     * Opens collection folder in file explorer
     */
    router.post('/open-folder', async (req, res) => {
        try {
            const { collectionId, backend, source } = req.body;

            if (!collectionId || !backend) {
                return res.status(400).json({ error: 'collectionId and backend are required' });
            }

            if (backend === 'qdrant') {
                return res.status(400).json({ error: 'Qdrant collections are stored remotely' });
            }

            const safeSource = sanitize(String(source || 'transformers'));
            const safeCollectionId = sanitize(String(collectionId));
            if (!safeSource || !safeCollectionId) {
                return res.status(400).json({ error: 'Invalid source or collectionId' });
            }

            let vectorsPath;
            let folderPath;
            try {
                vectorsPath = await fs.realpath(req.user.directories.vectors);
                folderPath = await fs.realpath(path.join(vectorsPath, safeSource, safeCollectionId));
            } catch {
                return res.status(404).json({ error: 'Folder not found' });
            }
            if (!folderPath.startsWith(vectorsPath + path.sep)) {
                return res.status(400).json({ error: 'Folder is outside the vectors directory' });
            }

            const opener = process.platform === 'win32' ? 'explorer'
                : process.platform === 'darwin' ? 'open'
                : 'xdg-open';
            execFile(opener, [folderPath], error => {
                // explorer exits non-zero even when the window opens.
                if (error && process.platform !== 'win32') console.error(`[${pluginName}] open-folder failed:`, error.message);
            });
            res.json({ success: true, path: folderPath });

        } catch (error) {
            console.error(`[${pluginName}] open-folder error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * GET /api/plugins/similharity/collections
     * Lists ALL collections across ALL backends
     */
    router.get('/collections', async (req, res) => {
        try {
            const vectorsPath = req.user.directories.vectors;
            const allCollections = await scanAllSourcesForCollections(vectorsPath, backendFor(req));

            res.json({
                success: true,
                count: allCollections.length,
                collections: allCollections
            });
        } catch (error) {
            console.error(`[${pluginName}] collections error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * GET /api/plugins/similharity/sources
     * Lists available embedding sources
     */
    router.get('/sources', async (req, res) => {
        try {
            const vectorsPath = req.user.directories.vectors;
            const entries = await fs.readdir(vectorsPath, { withFileTypes: true });
            const sources = entries.filter(e => e.isDirectory()).map(e => e.name);

            res.json({ success: true, sources });
        } catch (error) {
            console.error(`[${pluginName}] sources error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/get-embedding
     * Get embedding for single text
     */
    router.post('/get-embedding', async (req, res) => {
        try {
            const { text, source, model = '' } = req.body;

            if (!text || !source) {
                return res.status(400).json({ error: 'text and source are required' });
            }

            const embedding = await getEmbeddingForSource(source, text, model, req.user.directories, req);
            res.json({ success: true, embedding });

        } catch (error) {
            console.error(`[${pluginName}] get-embedding error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/batch-embeddings
     * Get embeddings for multiple texts
     */
    router.post('/batch-embeddings', async (req, res) => {
        try {
            const { texts, source, model = '' } = req.body;

            if (!Array.isArray(texts) || texts.some(text => typeof text !== 'string') || !source) {
                return res.status(400).json({ error: 'texts array and source are required' });
            }

            const embeddings = await getVectorsForSource(source, texts, model, req.user.directories, req);
            res.json({ success: true, embeddings });

        } catch (error) {
            console.error(`[${pluginName}] batch-embeddings error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    // ========================================================================
    // BACKEND MANAGEMENT ENDPOINTS
    // ========================================================================

    /**
     * GET /api/plugins/similharity/backend/health/:backend
     * Health check for specific backend
     */
    router.get('/backend/health/:backend', async (req, res) => {
        try {
            const { backend } = req.params;
            let healthy = false;
            let message = '';

            switch (backend) {
                case 'vectra':
                case 'standard':
                    healthy = true;
                    message = 'Vectra is always available (file-based)';
                    break;

                case 'qdrant':
                    healthy = await backendFor(req).healthCheck();
                    message = healthy ? 'Qdrant connected' : 'Qdrant not available';
                    break;

                default:
                    return res.status(400).json({ error: `Unknown backend: ${backend}` });
            }

            res.json({ backend, healthy, message });

        } catch (error) {
            console.error(`[${pluginName}] backend/health error:`, error);
            res.status(500).json({ backend: req.params.backend, healthy: false, error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/backend/init/:backend
     * Initialize specific backend
     */
    router.post('/backend/init/:backend', async (req, res) => {
        try {
            const { backend } = req.params;
            const config = req.body;

            switch (backend) {
                case 'vectra':
                case 'standard':
                    res.json({ success: true, message: 'Vectra requires no initialization' });
                    break;

                case 'qdrant':
                    await initializeBackend(req, config);
                    res.json({ success: true, message: 'Qdrant initialized' });
                    break;

                default:
                    return res.status(400).json({ error: `Unknown backend: ${backend}` });
            }

        } catch (error) {
            console.error(`[${pluginName}] backend/init error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/backend/migrate/qdrant
     * Preview or migrate legacy hash-only Qdrant point IDs.
     * Body: { collectionId?, dryRun? }. dryRun defaults to true.
     */
    router.post('/backend/migrate/qdrant', async (req, res) => {
        try {
            const collectionId = req.body?.collectionId || 'vecthare_main';
            const dryRun = req.body?.dryRun !== false;
            const result = await backendFor(req).migrateLegacyPointIds(collectionId, { dryRun });
            res.json({ success: true, ...result });
        } catch (error) {
            console.error(`[${pluginName}] Qdrant migration error:`, error);
            res.status(500).json({ success: false, error: error.message });
        }
    });

    // ========================================================================
    // UNIFIED CHUNK ENDPOINTS
    // ========================================================================

    /**
     * POST /api/plugins/similharity/chunks/list
     * List all chunks in a collection with pagination
     * Body: { backend, collectionId, source?, model?, offset?, limit?, includeVectors?, filters? }
     */
    router.post('/chunks/list', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                source = 'transformers',
                model = '',
                offset = 0,
                limit = 100,
                cursor,
                hashesOnly = false,
                includeVectors = false,
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }

            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
                return res.status(400).json({ error: 'Invalid offset or limit.' });
            }
            const handler = await getBackendHandler(backend, req);
            const result = await handler.list(collectionId, source, model, req.user.directories, {
                offset,
                limit,
                cursor,
                hashesOnly: hashesOnly === true,
                includeVectors,
                filters
            });

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                ...result
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/list error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * GET /api/plugins/similharity/chunks/:hash
     * Get single chunk by hash
     * Query: backend, collectionId, source?, model?
     */
    router.get('/chunks/:hash', async (req, res) => {
        try {
            const { hash } = req.params;
            const { backend = 'vectra', collectionId, source = 'transformers', model = '' } = req.query;
            // Parse filters from query string (JSON encoded)
            let filters = {};
            if (req.query.filters) {
                try {
                    filters = JSON.parse(req.query.filters);
                } catch {
                    return res.status(400).json({ error: 'Invalid filters JSON' });
                }
            }
            if (backend === 'qdrant' && defaultBackend.isSharedCollection(collectionId)
                && (typeof filters?.sourceId !== 'string' || !filters.sourceId.trim())) {
                return res.status(400).json({ error: 'Shared Qdrant lookup requires a logical collection ID' });
            }

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }

            const handler = await getBackendHandler(backend, req);
            const chunk = await handler.get(collectionId, hash, source, model, req.user.directories, filters);

            if (!chunk) {
                return res.status(404).json({ error: 'Chunk not found' });
            }

            res.json({ success: true, chunk });

        } catch (error) {
            console.error(`[${pluginName}] chunks/:hash error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/insert
     * Insert new chunks
     * Body: { backend, collectionId, items: [{hash, text, index, metadata?, vector?}], source?, model? }
     */
    router.post('/chunks/insert', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                items,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }
            if (!Array.isArray(items) || items.some(item => item?.hash == null || typeof item.text !== 'string' ||
                (item.vector != null && !validVector(item.vector)))) {
                return res.status(400).json({ error: 'items array with hash and text is required' });
            }

            const handler = await getBackendHandler(backend, req);
            if (items.length) await handler.insert(collectionId, items, source, model, req.user.directories, req, filters);

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                inserted: items.length
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/insert error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * PATCH /api/plugins/similharity/chunks/:hash/text
     * Update chunk text (triggers re-embedding)
     * Body: { backend, collectionId, text, source?, model?, preserveHash? }
     */
    router.patch('/chunks/:hash/text', async (req, res) => {
        try {
            const { hash } = req.params;
            const {
                backend = 'vectra',
                collectionId,
                text,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId || !text) {
                return res.status(400).json({ error: 'collectionId and text are required' });
            }

            const handler = await getBackendHandler(backend, req);
            const result = await handler.updateText(collectionId, hash, text, source, model, req.user.directories, req, filters);

            res.json({
                success: true,
                backend: handler.type,
                ...result
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/:hash/text error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * PATCH /api/plugins/similharity/chunks/:hash/metadata
     * Update chunk metadata (no re-embedding)
     * Body: { backend, collectionId, metadata, source?, model? }
     */
    router.patch('/chunks/:hash/metadata', async (req, res) => {
        try {
            const { hash } = req.params;
            const {
                backend = 'vectra',
                collectionId,
                metadata,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId || !metadata) {
                return res.status(400).json({ error: 'collectionId and metadata are required' });
            }

            const handler = await getBackendHandler(backend, req);
            const result = await handler.updateMetadata(collectionId, hash, metadata, source, model, req.user.directories, filters);

            res.json({
                success: true,
                backend: handler.type,
                ...result
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/:hash/metadata error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/delete
     * Delete chunks by hash
     * Body: { backend, collectionId, hashes, source?, model? }
     */
    router.post('/chunks/delete', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                hashes,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }
            if (!hashes || !Array.isArray(hashes)) {
                return res.status(400).json({ error: 'hashes array is required' });
            }

            const handler = await getBackendHandler(backend, req);
            const deleted = await handler.delete(collectionId, hashes, source, model, req.user.directories, filters);

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                deleted
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/delete error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/query
     * Query chunks by semantic similarity
     * Body: { backend, collectionId, queryVector OR searchText, topK?, threshold?, source?, model?, includeVectors? }
     */
    router.post('/chunks/query', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                queryVector,
                searchText,
                topK = 10,
                threshold = 0.0,
                source = 'transformers',
                model = '',
                includeVectors = false,
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }
            if (!Number.isSafeInteger(topK) || topK < 1 || (queryVector != null && !validVector(queryVector))) {
                return res.status(400).json({ error: 'Invalid topK or query vector.' });
            }
            if (!queryVector && !searchText) {
                return res.status(400).json({ error: 'queryVector or searchText is required' });
            }

            const handler = await getBackendHandler(backend, req);
            // Get query vector if not provided
            let vector = queryVector;
            if (!vector && searchText) {
                vector = await getEmbeddingForSource(source, searchText, model, req.user.directories, req);
            }

            const results = await handler.query(collectionId, vector, topK, threshold, source, model, req.user.directories, {
                includeVectors,
                filters
            });

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                count: results.length,
                results
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/query error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    // Resolve the embedding once and leave an ordered result for every target.
    // A broken index must not erase valid hits from the other collections.
    router.post('/chunks/query-multi', async (req, res) => {
        try {
            const {
                backend = 'vectra', targets, source = 'transformers', model = '',
                searchText, queryVector, topK = 10, threshold = 0, includeVectors = false,
            } = req.body;
            if (!Array.isArray(targets) || !targets.length || targets.length > 64 ||
                !Number.isSafeInteger(topK) || topK < 1 || !Number.isFinite(threshold) ||
                (queryVector != null ? !validVector(queryVector) : typeof searchText !== 'string' || !searchText.trim())) {
                return res.status(400).json({ error: 'Invalid query or target count. Use 1 to 64 collections.' });
            }
            for (const target of targets) {
                if (typeof target?.collectionId !== 'string' || !target.collectionId.trim()) {
                    return res.status(400).json({ error: 'Missing collection ID.' });
                }
                if (backend === 'qdrant' && !isValidQdrantName(target.collectionId)) {
                    return res.status(400).json({ error: 'Invalid Qdrant collection name.' });
                }
                if (backend === 'qdrant' && defaultBackend.isSharedCollection(target.collectionId) &&
                    (typeof target.filters?.sourceId !== 'string' || !target.filters.sourceId.trim())) {
                    return res.status(400).json({ error: 'Shared Qdrant requests require one logical collection ID' });
                }
            }
            const handler = await getBackendHandler(backend, req);
            const vector = queryVector ?? await getEmbeddingForSource(source, searchText, model, req.user.directories, req);
            const results = new Array(targets.length);
            let next = 0;
            async function worker() {
                while (next < targets.length && !res.destroyed) {
                    const i = next++;
                    const { collectionId, filters } = targets[i];
                    try {
                        results[i] = { results: await handler.query(collectionId, vector, topK, threshold,
                            source, model, req.user.directories, { filters, includeVectors }) };
                    } catch (error) {
                        console.error('[similharity] Collection query failed:', error.message);
                        results[i] = { error: 'Collection query failed.' };
                    }
                }
            }
            await Promise.all(Array.from({ length: Math.min(targets.length, 4) }, worker));
            res.json({ success: true, results });
        } catch (error) {
            console.error('[similharity] Multi-query failed:', error.message);
            res.status(500).json({ error: 'Multi-query failed.' });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/hybrid-query
     * Hybrid search combining vector similarity and keyword matching
     * Body: { backend, collectionId, searchText OR queryVector, keywords?, topK?, options?, filters?, source?, model? }
     */
    router.post('/chunks/hybrid-query', async (req, res) => {
        try {
            const {
                backend = 'qdrant',
                collectionId,
                queryVector,
                searchText,
                keywords,
                topK = 10,
                options = {},
                filters = {},
                source = 'transformers',
                model = '',
                hybridOptions = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }
            if (!Number.isSafeInteger(topK) || topK < 1 || (queryVector != null && !validVector(queryVector))) {
                return res.status(400).json({ error: 'Invalid topK or query vector.' });
            }
            if (!queryVector && !searchText) {
                return res.status(400).json({ error: 'queryVector or searchText is required' });
            }

            // Only Qdrant supports native hybrid query
            if (backend !== 'qdrant') {
                return res.status(400).json({ error: `Backend ${backend} does not support native hybrid query` });
            }

            const qdrant = backendFor(req);
            // Generate embedding if searchText provided
            let vector = queryVector;
            if (!vector && searchText) {
                vector = await getEmbeddingForSource(source, searchText, model, req.user.directories, req);
            }

            const searchKeywords = Array.isArray(keywords)
                ? keywords.filter(keyword => typeof keyword === 'string' && keyword.trim())
                : extractSearchKeywords(searchText || '');

            // Merge hybridOptions with options
            const mergedOptions = {
                ...hybridOptions,
                ...options
            };

            const results = await qdrant.hybridQuery(
                collectionId,
                vector,
                searchKeywords,
                topK,
                mergedOptions,
                filters
            );

            res.json({
                success: true,
                backend: 'qdrant',
                collectionId,
                count: results.length,
                results: results.map(r => ({
                    hash: r.hash,
                    text: r.text,
                    score: r.score,
                    metadata: r.metadata,
                    vectorScore: r.debug?.vectorScore,
                    textScore: r.debug?.keywordScore,
                    debug: r.debug
                }))
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/hybrid-query error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/purge
     * Purge all chunks in a collection
     * Body: { backend, collectionId, source?, model? }
     */
    router.post('/chunks/purge', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }

            const handler = await getBackendHandler(backend, req);
            await handler.purge(collectionId, source, model, req.user.directories, filters);

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                message: `Collection ${collectionId} purged`
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/purge error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/purge-all
     * Deletes the entire vectors folder
     */
    router.post('/purge-all', async (req, res) => {
        try {
            await purgeIndexes(req.user.directories);
            res.json({ success: true, message: 'All vectors purged' });
        } catch (error) {
            console.error(`[${pluginName}] purge-all error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/rerank
     * Rerank documents using BananaBread's reranking endpoint
     * Body: { apiUrl, query, documents, top_k? }
     */
    router.post('/rerank', async (req, res) => {
        try {
            const {
                apiUrl = 'http://localhost:8008',
                apiKey = '',
                query,
                documents,
                top_k = 10,
                task_description
            } = req.body;

            if (!query || !documents || !Array.isArray(documents)) {
                return res.status(400).json({ error: 'query and documents array required' });
            }

            const url = bananaBreadEndpoint(apiUrl, '/v1/rerank');

            // Default task description if not provided
            const finalTaskDescription = task_description || "Given the following document from a role play, which of the following documents are most relevant to it?";

            const headers = { 'Content-Type': 'application/json' };
            if (apiKey) {
                headers['Authorization'] = `Bearer ${apiKey}`;
            }

            const response = await fetch(url.toString(), {
                method: 'POST',
                headers: headers,
                signal: AbortSignal.timeout(60000),
                body: JSON.stringify({
                    query,
                    documents,
                    top_k,
                    return_documents: false,
                    task_description: finalTaskDescription
                }),
            });

            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`BananaBread rerank failed: ${response.statusText} ${errorText}`);
            }

            const data = await response.json();
            res.json(data);
        } catch (error) {
            console.error(`[${pluginName}] rerank error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    /**
     * POST /api/plugins/similharity/chunks/stats
     * Get collection statistics
     * Body: { backend, collectionId, source?, model? }
     */
    router.post('/chunks/stats', async (req, res) => {
        try {
            const {
                backend = 'vectra',
                collectionId,
                source = 'transformers',
                model = '',
                filters = {}
            } = req.body;

            if (!collectionId) {
                return res.status(400).json({ error: 'collectionId is required' });
            }

            const handler = await getBackendHandler(backend, req);
            const stats = await handler.stats(collectionId, source, model, req.user.directories, filters);

            res.json({
                success: true,
                backend: handler.type,
                collectionId,
                stats
            });

        } catch (error) {
            console.error(`[${pluginName}] chunks/stats error:`, error);
            res.status(500).json({ error: error.message });
        }
    });

    console.log(`[${pluginName}] Plugin initialized successfully`);
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get multiple embeddings for texts from specified source
 */
async function getVectorsForSource(source, texts, model, directories, req) {
    const batchSize = 16;
    const results = [];
    for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const vectors = await embedBatch(source, batch, model, directories, req);
        if (!Array.isArray(vectors) || vectors.length !== batch.length || vectors.some(v => !validVector(v))) {
            throw new Error('Invalid embedding batch. Check the provider response.');
        }
        for (const vector of vectors) checkDimensions(results[0] ?? vectors[0], vector);
        results.push(...vectors);
    }
    return results;
}

function bananaBreadEndpoint(apiUrl, endpoint) {
    const url = new URL(apiUrl);
    // Accept a base URL, an OpenAI-style base ending in /v1, or a full
    // endpoint URL. Preserve a reverse proxy's path and query parameters.
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:v1(?:\/(?:embeddings|rerank))?|embedding)$/, '') + endpoint;
    return url;
}

async function embedBatch(source, texts, model, directories, req) {
    // Applied here only, so stored text and keyword matching never see the prefix.
    const prefix = req?.body?.embeddingPrefix;
    if (typeof prefix === 'string' && prefix) texts = texts.map(text => prefix + text);

    // Specialized batch handling
    if (source === 'bananabread') {
        // BananaBread llama.cpp-compatible endpoint
        let apiUrl = req.body.apiUrl || 'http://localhost:8008';
        let apiKey = req.body.apiKey || '';

        if (!apiUrl || typeof apiUrl !== 'string' || apiUrl.trim() === '') {
            throw new Error('BananaBread: apiUrl is missing or invalid. Configure the embedding URL in VectHare settings.');
        }
        apiUrl = apiUrl.trim();

        let url;
        try {
            url = bananaBreadEndpoint(apiUrl, '/embedding');
        } catch (e) {
            throw new Error(`BananaBread: Invalid URL format "${apiUrl}" - ${e.message}`);
        }

        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) {
            headers['Authorization'] = `Bearer ${apiKey}`;
        }

        const response = await fetch(url.toString(), {
            method: 'POST', headers,
            body: JSON.stringify({ content: texts }),
            signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) throw new Error('BananaBread embedding request failed (HTTP ' + response.status + ').');
        const { embedding } = await response.json();
        return texts.length === 1 && typeof embedding?.[0] === 'number' ? [embedding] : embedding;
    }

    // Host adapters preserve authentication and response order. Use their
    // single-item methods only on hosts without the corresponding batch API.
    async function run(batch, single, ...args) {
        if (batch) return batch(texts, ...args);
        const vectors = [];
        for (const text of texts) vectors.push(await single(text, ...args));
        return vectors;
    }
    const url = req.body?.apiUrl;
    switch (source) {
        case 'transformers': {
            const provider = await import('../../src/vectors/embedding.js');
            return run(provider.getTransformersBatchVector, provider.getTransformersVector);
        }
        case 'llamacpp': {
            const { getLlamaCppBatchVector: batch, getLlamaCppVector: single } = await import('../../src/vectors/llamacpp-vectors.js');
            const base = url || 'http://localhost:8080';
            // Older SillyTavern builds predate the router model argument.
            return (batch ?? single).length === 3
                ? run(batch, single, base, directories)
                : run(batch, single, base, model, directories);
        }
        case 'ollama': {
            const provider = await import('../../src/vectors/ollama-vectors.js');
            return run(provider.getOllamaBatchVector, provider.getOllamaVector, url || 'http://localhost:11434', model, req.body?.keep || false, directories);
        }
        case 'openai':
        case 'togetherai':
        case 'mistral':
        case 'electronhub':
        case 'openrouter': {
            const provider = await import('../../src/vectors/openai-vectors.js');
            const effectiveModel = source === 'electronhub' && !model ? 'text-embedding-ada-002' : model;
            return run(provider.getOpenAIBatchVector, provider.getOpenAIVector, source, directories, effectiveModel);
        }
        case 'cohere': {
            const provider = await import('../../src/vectors/cohere-vectors.js');
            const isQuery = req.path !== '/chunks/insert' && !req.path?.endsWith('/text') && req.path !== '/batch-embeddings';
            return run(provider.getCohereBatchVector, provider.getCohereVector, isQuery, directories, model);
        }
        case 'vllm': {
            const provider = await import('../../src/vectors/vllm-vectors.js');
            return run(provider.getVllmBatchVector, provider.getVllmVector, url || 'http://localhost:8000', model, directories);
        }
        case 'nomicai': {
            const provider = await import('../../src/vectors/nomicai-vectors.js');
            return run(provider.getNomicAIBatchVector, provider.getNomicAIVector, source, directories);
        }
        case 'palm':
        case 'vertexai': {
            const provider = await import('../../src/vectors/google-vectors.js');
            return source === 'palm'
                ? run(provider.getMakerSuiteBatchVector, provider.getMakerSuiteVector, model, req)
                : run(provider.getVertexBatchVector, provider.getVertexVector, model, req);
        }
        case 'extras': {
            const provider = await import('../../src/vectors/extras-vectors.js');
            return run(provider.getExtrasBatchVector, provider.getExtrasVector, req.body?.extrasUrl || 'http://localhost:5100', req.body?.extrasKey || '');
        }
        case 'koboldcpp':
            return run(null, _getKoboldCppEmbedding, model, req);
        default:
            throw new Error('Unknown vector source.');
    }
}

/**
 * Wrapper for single embedding (backwards compatibility)
 */
async function getEmbeddingForSource(source, text, model, directories, req) {
    const vectors = await getVectorsForSource(source, [text], model, directories, req);
    return vectors[0];
}

/**
 * Helper function for KoboldCpp embedding generation
 * @param {string} text - Text to embed
 * @param {string} model - Model name
 * @param {object} req - Request object containing apiUrl
 * @returns {Promise<number[]>} Embedding vector
 */
async function _getKoboldCppEmbedding(text, model, req) {
    const apiUrl = req.body?.apiUrl || 'http://localhost:5001';

    let url;
    try {
        url = new URL(apiUrl);
        // Ensure we're hitting the embeddings endpoint
        if (!url.pathname.includes('/embeddings')) {
            url.pathname = url.pathname.replace(/\/v1\/?$/, '');
            url.pathname = url.pathname.replace(/\/?$/, '/v1/embeddings').replace(/\/+/g, '/');
        }
    } catch (e) {
        throw new Error(`KoboldCpp: Invalid URL format "${apiUrl}" - ${e.message}`);
    }

    const response = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify({
            input: text,
            model: model || 'koboldcpp',
        }),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`KoboldCpp: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const data = await response.json();
    // OpenAI format: { data: [{ embedding: [...] }] }
    if (data?.data?.[0]?.embedding) {
        return data.data[0].embedding;
    }
    // Fallback: direct embedding array
    if (Array.isArray(data?.embedding)) {
        return data.embedding;
    }
    throw new Error('KoboldCpp: Invalid response format - no embedding found');
}

/**
 * Simple string hash function
 */
function getStringHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return Math.abs(hash);
}

/**
 * Scan all sources for collections
 */
async function scanAllSourcesForCollections(vectorsPath, qdrantBackend) {
    const allCollections = [];

    try {
        // Scan vectra indexes
        const vectraIndexes = await findAllIndexes(vectorsPath);

        const vectraCollectionMap = new Map();
        for (const index of vectraIndexes) {
            const key = `${index.source}:${index.collectionId}`;

            if (!vectraCollectionMap.has(key)) {
                vectraCollectionMap.set(key, {
                    id: index.collectionId,
                    source: index.source,
                    backend: 'vectra',
                    indexes: [],
                    totalChunks: 0
                });
            }

            const chunkCount = await getChunkCountFromIndex(index.indexPath);
            vectraCollectionMap.get(key).indexes.push({
                modelPath: index.modelPath,
                chunkCount: chunkCount
            });
            vectraCollectionMap.get(key).totalChunks += chunkCount;
        }

        for (const collection of vectraCollectionMap.values()) {
            if (!collection.id) continue;

            const primaryIndex = collection.indexes.reduce((best, curr) =>
                curr.chunkCount > best.chunkCount ? curr : best
            , collection.indexes[0]);

            const models = collection.indexes.map(idx => ({
                name: idx.modelPath || '(default)',
                path: idx.modelPath,
                chunkCount: idx.chunkCount
            }));

            allCollections.push({
                id: collection.id,
                source: collection.source,
                backend: 'vectra',
                chunkCount: collection.totalChunks,
                modelCount: collection.indexes.length,
                model: primaryIndex?.modelPath || '',
                models: models
            });
        }

        // Scan Qdrant (uses REST API, so check if initialized via baseUrl)
        try {
            if (qdrantBackend.baseUrl) {
                const collections = await qdrantBackend.getCollections();
                if (collections.length) {

                    for (const collectionName of collections) {
                        if (!isValidQdrantName(collectionName)) continue;
                        const { items, total } = await qdrantBackend.listPage(collectionName, {}, {
                            physicalName: true,
                            limit: collectionName === SHARED_COLLECTION ? Number.MAX_SAFE_INTEGER : 1,
                            fields: { include: ['content_type', 'embeddingSource', 'embeddingModel'] },
                        });

                        if (collectionName === SHARED_COLLECTION) {
                            const tenants = new Map();
                            for (const { metadata } of items) {
                                const id = metadata?.content_type;
                                if (!id) continue;
                                if (!tenants.has(id)) tenants.set(id, {
                                    id, backend: 'qdrant', multitenancy: true, chunkCount: 0, modelCount: 1,
                                    source: metadata.embeddingSource || 'transformers', model: metadata.embeddingModel || '',
                                });
                                tenants.get(id).chunkCount++;
                            }
                            allCollections.push(...tenants.values());
                            continue;
                        }

                        // Extract source from collection name (format: "source:id" or "backend:source:id")
                        let source = 'unknown';
                        const parts = collectionName.split(':');
                        if (parts.length === 2) {
                            // Format: "source:id"
                            source = parts[0];
                        } else if (parts.length >= 3 && parts[0] === 'qdrant') {
                            // Format: "backend:source:id"
                            source = parts[1];
                        } else if (items.length > 0 && items[0].metadata?.embeddingSource) {
                            // Fallback: get from item metadata
                            source = items[0].metadata.embeddingSource;
                        }

                        allCollections.push({
                            id: collectionName,
                            source: source,
                            backend: 'qdrant',
                            chunkCount: total,
                            modelCount: 1
                        });
                    }
                }
            }
        } catch (e) {
            console.warn(`[${pluginName}] Qdrant: Failed to scan collections:`, e.message);
        }

    } catch (error) {
        console.error(`[${pluginName}] Error scanning collections:`, error);
    }

    return allCollections;
}

/**
 * Find all vectra index.json files
 */
async function findAllIndexes(dir, relativePath = '') {
    const results = [];

    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            const newRelativePath = relativePath ? path.join(relativePath, entry.name) : entry.name;

            if (entry.isDirectory()) {
                const subResults = await findAllIndexes(fullPath, newRelativePath);
                results.push(...subResults);
            } else if (entry.isFile() && entry.name === 'index.json') {
                const pathParts = newRelativePath.split(path.sep);
                if (pathParts.length >= 3) {
                    results.push({
                        indexPath: fullPath,
                        collectionId: pathParts[1],
                        source: pathParts[0],
                        modelPath: pathParts.slice(2, -1).join(path.sep),
                        relativePath: newRelativePath
                    });
                }
            }
        }
    } catch (e) {
        // Directory may not exist or not be readable - log at debug level since this is recursive
        if (relativePath === '') {
            console.warn(`[${pluginName}] Vectra: Failed to scan vectors directory:`, e.message);
        }
    }

    return results;
}

/**
 * Get chunk count from vectra index
 */
async function getChunkCountFromIndex(indexPath) {
    try {
        return await countIndexItems(indexPath);
    } catch (e) {
        console.warn(`[${pluginName}] Vectra: Failed to get chunk count from ${indexPath}:`, e.message);
        return 0;
    }
}

export { extractSearchKeywords };

export async function exit() {
    initializing.clear();
    connections.clear();
    console.log(`[${pluginName}] Plugin shutting down...`);
}

export const info = {
    id: pluginName,
    name: 'Similharity',
    description: 'Unified vector database backend for VectHare - supports Vectra and Qdrant',
    version: pluginVersion
};
