/**
 * ============================================================================
 * STANDARD BACKEND (Vectra - ST Native + Plugin)
 * ============================================================================
 * Uses Similharity for metadata and scored search when available.
 * Supports native SillyTavern on installations without the plugin.
 *
 * This is the default backend - no setup required.
 *
 * @author VectHare
 * @version 3.1.0
 * ============================================================================
 */

import { getRequestHeaders } from '../../../../../script.js';
import { VectorBackend } from './backend-interface.js';
import { extension_settings } from '../../../../extensions.js';
import { textgen_types, textgenerationwebui_settings } from '../../../../textgen-settings.js';
import { oai_settings } from '../../../../openai.js';
import { secret_state } from '../../../../secrets.js';
import AsyncUtils from '../utils/async-utils.js';
import { pluginRequest, modelFromSettings, SimilharityBackend } from './similharity-backend.js';
import { logger } from '../utils/logger.js';

/**
 * Build provider-specific parameters for API requests.
 * @param {object} settings - VectHare settings
 * @param {boolean} isQuery - Whether this is a query operation
 * @returns {object} Provider-specific parameters
 */
function getProviderSpecificParams(settings, isQuery = false) {
    const params = {};
    const source = settings.source;

    switch (source) {
        case 'extras':
            params.extrasUrl = extension_settings.apiUrl;
            params.extrasKey = extension_settings.apiKey;
            break;

        case 'cohere':
            params.input_type = isQuery ? 'search_query' : 'search_document';
            break;

        case 'ollama':
            params.apiUrl = settings.use_alt_endpoint
                ? settings.alt_endpoint_url
                : textgenerationwebui_settings.server_urls[textgen_types.OLLAMA];
            params.keep = !!settings.ollama_keep;
            break;

        case 'llamacpp':
            params.apiUrl = settings.use_alt_endpoint
                ? settings.alt_endpoint_url
                : textgenerationwebui_settings.server_urls[textgen_types.LLAMACPP];
            break;

        case 'vllm':
            params.apiUrl = settings.use_alt_endpoint
                ? settings.alt_endpoint_url
                : textgenerationwebui_settings.server_urls[textgen_types.VLLM];
            break;

        case 'bananabread':
            params.apiUrl = settings.use_alt_endpoint
                ? settings.alt_endpoint_url
                : 'http://localhost:8008';
            if (secret_state['bananabread_api_key']) {
                const secrets = secret_state['bananabread_api_key'];
                const activeSecret = Array.isArray(secrets) ? (secrets.find(s => s.active) || secrets[0]) : null;
                if (activeSecret) {
                    params.apiKey = activeSecret.value;
                }
            }
            break;

        case 'palm':
            params.api = 'makersuite';
            break;

        case 'vertexai':
            params.api = 'vertexai';
            params.vertexai_auth_mode = oai_settings.vertexai_auth_mode;
            params.vertexai_region = oai_settings.vertexai_region;
            params.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
            break;

        default:
            break;
    }

    return params;
}

// Native SillyTavern filters by similarity but returns metadata without
// scores. Preserve the verified lower bound and the original rank, including
// explicit zeroes from hosts which do return scores.
function nativeResults(data, threshold) {
    const metadata = (data.metadata || []).map((row, i) => ({
        ...row,
        hash: row.hash ?? data.hashes?.[i],
        ...(row.score == null && { score: threshold, scoreUnavailable: true }),
    }));
    return { hashes: metadata.map(row => row.hash), metadata };
}

function pluginSettings(settings, queryVector) {
    return {
        ...settings,
        inference_request_args: queryVector ? {} : settings.inference_request_args ?? getProviderSpecificParams(settings, true),
    };
}

export class StandardBackend extends VectorBackend {
    constructor() {
        super();
        this.pluginAvailable = false;
        this.pluginSearch = new SimilharityBackend('vectra', 'Vectra');
    }

    async initialize(settings) {
        this.checked = true;
        this.lastProbe = Date.now();
        // Check if plugin is available
        logger.debug('VectHare: Checking plugin availability...');
        try {
            const response = await pluginRequest('/health');
            logger.debug('VectHare: Plugin health check response:', response.status, response.ok);
            this.pluginAvailable = response.ok;

            if (this.pluginAvailable) {
                this.pluginSearch.multiSupported = undefined;
                await pluginRequest('/backend/init/vectra', { method: 'POST' });
                logger.debug('VectHare: Standard backend initialized (plugin available)');
            } else {
                logger.debug('VectHare: Standard backend initialized (native ST API only - health check failed)');
            }
        } catch (e) {
            logger.debug('VectHare: Standard backend initialized (native ST API only - error:', e.message, ')');
            this.pluginAvailable = false;
        }
        
    }

    async healthCheck() {
        // A tab can outlive a server restart or plugin installation.
        if (this.checked && Date.now() - this.lastProbe >= 60000) await this.initialize();
        if (this.pluginAvailable) return true;
        try {
            // Quick test: try to list a non-existent collection (should return empty array or error)
            const response = await fetch('/api/vector/list', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    collectionId: '__vecthare_health_check__',
                    source: 'transformers'
                }),
            });
            // 200 = works (empty collection), 500 = syntax error (no collection), both are "working"
            return response.status === 200 || response.status === 500;
        } catch (error) {
            console.error('[Standard] Health check failed:', error);
            return false;
        }
    }

    /**
     * Get saved hashes for a collection
     * Uses the selected Vectra API
     */
    async getSavedHashes(collectionId, settings) {
        const model = modelFromSettings(settings);

        const response = await fetch('/api/vector/list', {
            method: 'POST',
            ...(settings.embedding_signal && { signal: settings.embedding_signal }),
            headers: getRequestHeaders(),
            body: JSON.stringify({
                collectionId: collectionId,
                source: settings.source || 'transformers',
                model: model,
            }),
        });

        if (!response.ok) {
            // Collection doesn't exist or error

            const errorBody = await response.text().catch(() => 'No response body');
            throw new Error(`Failed to get saved hashes: ${response.status} ${response.statusText} - ${errorBody}`);
        }

        const data = await response.json();
        // Native API returns array of hashes directly
        if (!Array.isArray(data)) throw new Error('Native vector storage returned an invalid hash list.');
        return data;
    }

    /**
     * Insert vector items into a collection
     * Uses plugin API if available (for metadata support), falls back to native ST API
     */
    async insertVectorItems(collectionId, items, settings) {
        if (items.length === 0) return;

        if (items.some(i => i.vector) && !this.pluginAvailable && !['webllm', 'koboldcpp'].includes(settings.source)) throw new Error('This native namespace does not accept precomputed vectors. Similharity is required.');
        const providerParams = getProviderSpecificParams(settings, false);
        const model = modelFromSettings(settings);

        // Log chunk statistics for debugging OOM issues
        const textLengths = items.map(item => (item.text || '').length);
        const maxLen = Math.max(...textLengths);
        const longestChunkIndex = textLengths.indexOf(maxLen);
        const avgLen = Math.round(textLengths.reduce((a, b) => a + b, 0) / textLengths.length);

        // Count how many chunks have keywords
        const chunksWithKeywords = items.filter(item => item.keywords && item.keywords.length > 0).length;

        logger.debug(`VectHare: Embedding ${items.length} chunks (avg: ${avgLen} chars, max: ${maxLen} chars at index ${longestChunkIndex}) - ${chunksWithKeywords} chunks have keywords`);

        // Debug: Log first chunk's keywords if any
        if (chunksWithKeywords > 0) {
            const firstChunkWithKeywords = items.find(item => item.keywords && item.keywords.length > 0);
            logger.debug(`VectHare: First chunk keywords:`, firstChunkWithKeywords.keywords);
        }

        // Warn if chunks are unusually large (potential OOM risk)
        if (maxLen > 2000) {
            console.warn(`VectHare: Large chunk detected (${maxLen} chars). If you see OOM errors, try reducing chunk size.`);
        }

        try {
            // Try plugin API first (supports metadata) - fallback to native API if unavailable
            logger.debug('VectHare: this.pluginAvailable =', this.pluginAvailable);
            let usePluginApi = this.pluginAvailable;
            let endpoint = usePluginApi ? '/api/plugins/similharity/chunks/insert' : '/api/vector/insert';

            logger.debug(`VectHare: Using ${usePluginApi ? 'PLUGIN' : 'NATIVE'} API for insertion (${endpoint})`);
            
            // Warn if keywords will be lost
            if (!usePluginApi && chunksWithKeywords > 0) {
                console.warn(`⚠️ VectHare: ${chunksWithKeywords} chunks have keywords, but native ST API doesn't support metadata!`);
                console.warn(`⚠️ VectHare: Install the Similharity plugin to save keywords: https://github.com/SillyTavern/SillyTavern-Extras-Similharity-plugin`);
            }

            const payload = usePluginApi ? {
                backend: 'vectra',
                ...(!items[0]?.vector && (settings.inference_request_args ?? providerParams)),
                ...(settings.embedding_document_prefix && { embeddingPrefix: settings.embedding_document_prefix }),
                collectionId: collectionId,
                items: items.map(item => {
                    const mappedItem = {
                        hash: item.hash,
                        text: item.text || '',
                        index: item.index ?? 0,
                        vector: item.vector,
                        metadata: {
                            ...item.metadata,
                            keywords: item.keywords ?? item.metadata?.keywords ?? [],
                            importance: item.importance ?? item.metadata?.importance,
                            customWeights: item.customWeights ?? item.metadata?.customWeights,
                            disabledKeywords: item.disabledKeywords ?? item.metadata?.disabledKeywords,
                            chunkGroup: item.chunkGroup ?? item.metadata?.chunkGroup,
                            conditions: item.conditions ?? item.metadata?.conditions,
                            summary: item.summary ?? item.metadata?.summary,
                            isSummaryChunk: item.isSummaryChunk ?? item.metadata?.isSummaryChunk,
                            parentHash: item.parentHash ?? item.metadata?.parentHash,
                        },
                    };
                    // Debug: Log first item's metadata
                    if (item === items[0] && item.keywords?.length > 0) {
                        logger.debug(`VectHare: First item metadata being sent:`, mappedItem.metadata);
                    }
                    return mappedItem;
                }),
                source: settings.source || 'transformers',
                model: model,
            } : {
                collectionId: collectionId,
                items: items.map(item => ({
                    hash: item.hash,
                    text: item.text || '',
                    index: item.index ?? 0,
                })),
                source: settings.source || 'transformers',
                model: model,
                // Pass embeddings if pre-computed (for webllm, koboldcpp, bananabread)
                embeddings: items[0]?.vector ? Object.fromEntries(items.map(i => [
                    i.text || '',
                    i.vector
                ])) : undefined,
                ...providerParams,
            };

            const response = await fetch(endpoint, {
                method: 'POST',
                ...(settings.embedding_signal && { signal: settings.embedding_signal }),
                headers: getRequestHeaders(),
                body: JSON.stringify(payload),
            });

            if (!response.ok) {
                const errorBody = await response.text().catch(() => 'No response body');
                throw new Error(`Failed to insert vectors: ${response.status} - ${errorBody}`);
            }

            logger.debug(`VectHare Standard: Inserted ${items.length} vectors into ${collectionId}`);
        } catch (error) {
            // Enhanced error logging for OOM debugging
            const isOOM = error.message?.includes('OrtRun') || error.message?.includes('error code = 6');
            if (isOOM) {
                console.error(`VectHare: ONNX OOM Error while embedding. Diagnostics:`);
                console.error(`  - Provider: ${settings.source}`);
                console.error(`  - Model: ${model || '(default)'}`);
                console.error(`  - Batch size: ${items.length} chunks`);
                console.error(`  - Largest chunk: ${maxLen} chars (index ${longestChunkIndex})`);
                console.error(`  - Average chunk: ${avgLen} chars`);
                console.error(`  - Tip: Try reducing chunk size in settings, or use a smaller embedding model`);
            }
            throw error;
        }
    }

    /**
     * Delete vector items from a collection
     * Uses the selected Vectra API
     */
    async deleteVectorItems(collectionId, hashes, settings) {
        if (this.pluginAvailable) return this.pluginSearch.deleteVectorItems(collectionId, hashes, settings);
        const response = await fetch('/api/vector/delete', {
            method: 'POST',
            ...(settings.embedding_signal && { signal: settings.embedding_signal }),
            headers: getRequestHeaders(),
            body: JSON.stringify({
                collectionId: collectionId,
                hashes: hashes,
                source: settings.source || 'transformers',
                model: modelFromSettings(settings),
            }),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => 'No response body');
            throw new Error(`Failed to delete vectors: ${response.status} ${response.statusText} - ${errorBody}`);
        }
    }

    /**
     * Query a collection for similar vectors
     * Uses the selected Vectra API
     */
    async queryCollection(collectionId, searchText, topK, settings, queryVector = null) {
        if (this.pluginAvailable) {
            return this.pluginSearch.queryCollection(collectionId, searchText, topK,
                pluginSettings(settings, queryVector), queryVector, settings.score_threshold ?? 0);
        }
        if (queryVector && !['webllm', 'koboldcpp'].includes(settings.source)) throw new Error('This native namespace does not accept precomputed vectors. Similharity is required.');
        const providerParams = getProviderSpecificParams(settings, true);
        const model = modelFromSettings(settings);

        const requestBody = {
            collectionId: collectionId,
            searchText: searchText,
            topK: topK,
            threshold: settings.score_threshold || 0.0,
            source: settings.source || 'transformers',
            model: model,
            ...providerParams,
        };

        // If we have a pre-computed query vector (for webllm, koboldcpp, bananabread)
        if (queryVector) {
            requestBody.embeddings = { [searchText]: queryVector };
        }

        const response = await fetch('/api/vector/query', {
            method: 'POST',
            ...(settings.embedding_signal && { signal: settings.embedding_signal }),
            headers: getRequestHeaders(),
            body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => 'No response body');
            throw new Error(`Failed to query collection: ${response.status} ${response.statusText} - ${errorBody}`);
        }

        const data = await response.json();

        return nativeResults(data, requestBody.threshold);
    }

    /**
     * Query multiple collections
     * Uses the selected Vectra API
     */
    async queryMultipleCollections(collectionIds, searchText, topK, threshold, settings, queryVector = null) {
        if (this.pluginAvailable) {
            return this.pluginSearch.queryMultipleCollections(collectionIds, searchText, topK, threshold,
                pluginSettings(settings, queryVector), queryVector);
        }
        threshold = settings.native_score_threshold ?? threshold;
        if (queryVector && !['webllm', 'koboldcpp'].includes(settings.source)) throw new Error('This native namespace does not accept precomputed vectors. Similharity is required.');
        const providerParams = getProviderSpecificParams(settings, true);
        const model = modelFromSettings(settings);

        const requestBody = {
            collectionIds: collectionIds,
            searchText: searchText,
            topK: topK,
            threshold: threshold,
            source: settings.source || 'transformers',
            model: model,
            ...providerParams,
        };

        if (queryVector) {
            requestBody.embeddings = { [searchText]: queryVector };
        }

        const response = await fetch('/api/vector/query-multi', {
            method: 'POST',
            ...(settings.embedding_signal && { signal: settings.embedding_signal }),
            headers: getRequestHeaders(),
            body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
            // Fallback: query each collection individually
            console.warn('VectHare: query-multi failed, falling back to individual queries');
            const results = {};
            const errors = [];
            const fallbackSettings = { ...settings, score_threshold: threshold };
            const concurrency = Math.max(1, Math.min(8, Number(settings.multi_query_concurrency) || 4));
            await AsyncUtils.parallel(collectionIds.map(collectionId => async () => {
                try {
                    results[collectionId] = await this.queryCollection(collectionId, searchText, topK, fallbackSettings, queryVector);
                } catch (e) {
                    console.error(`VectHare: Query failed for collection ${collectionId}:`, e.message);
                    errors.push(`${collectionId}: ${e.message}`);
                    results[collectionId] = { hashes: [], metadata: [], error: e.message };
                }
            }), concurrency);
            if (errors.length > 0) {
                console.error(`VectHare: ${errors.length} collection(s) failed to query:`, errors);
            }
            return results;
        }

        const data = await response.json();
        return Object.fromEntries(Object.entries(data).map(([id, rows]) => [id, nativeResults(rows, threshold)]));
    }

    /**
     * Purge (delete) a collection
     * Uses the selected Vectra API
     */
    async purgeVectorIndex(collectionId, settings) {
        if (this.pluginAvailable) {
            const response = await pluginRequest('/chunks/purge', { body: { backend: 'vectra', collectionId, source: settings.source || 'transformers', model: modelFromSettings(settings) } });
            if (!response.ok) throw new Error(`Failed to purge collection: HTTP ${response.status}`);
            return;
        }
        const hashes = await this.getSavedHashes(collectionId, settings);
        if (hashes.length) await this.deleteVectorItems(collectionId, hashes, settings);
    }

    async purgeFileVectorIndex(collectionId, settings) {
        return this.purgeVectorIndex(collectionId, settings);
    }

    /**
     * Purge all vector indexes
     * Uses the selected Vectra API
     */
    async purgeAllVectorIndexes(settings) {
        const response = await fetch('/api/vector/purge-all', {
            method: 'POST',
            headers: getRequestHeaders(),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => 'No response body');
            throw new Error(`Failed to purge all: ${response.status} ${response.statusText} - ${errorBody}`);
        }
    }

    // ========================================================================
    // EXTENDED API METHODS (plugin-only, graceful fallback)
    // ========================================================================

    /**
     * List chunks with pagination (plugin-only feature)
     * Falls back to basic hash list if plugin unavailable
     */
    async listChunks(collectionId, settings, options = {}) {
        if (this.pluginAvailable || (settings._storageReadOnly && !this.checked)) {
            const response = await pluginRequest('/chunks/list', {
                signal: settings.embedding_signal,
                body: {
                    backend: 'vectra', collectionId, source: settings.source || 'transformers',
                    model: modelFromSettings(settings), offset: options.offset || 0,
                    limit: options.limit || 100, includeVectors: options.includeVectors || false,
                    ...(options.hashesOnly && { hashesOnly: true }),
                },
            });
            if (response.ok) return response.json();
            // Never turn a storage failure into an apparently empty snapshot.
            if (![404, 405].includes(response.status)) throw new Error(`Vectra enumeration failed (${response.status})`);
        }

        // Fallback: use native list (hashes only)
        const hashes = await this.getSavedHashes(collectionId, settings);
        return {
            hashesOnly: true,
            items: hashes.map(hash => ({ hash, text: '', metadata: {} })),
            total: hashes.length,
        };
    }

    /**
     * Get a single chunk by hash (plugin-only feature)
     * Returns null if plugin unavailable
     */
    async getChunk(collectionId, hash, settings) {
        if (!this.pluginAvailable) return null;

        try {
            const response = await fetch(`/api/plugins/similharity/chunks/${encodeURIComponent(hash)}?` + new URLSearchParams({
                backend: 'vectra',
                collectionId: collectionId,
                source: settings.source || 'transformers',
                model: modelFromSettings(settings),
            }), {
                headers: getRequestHeaders(),
            });

            if (response.ok) {
                const data = await response.json();
                return data.chunk;
            }
        } catch (e) {
            console.warn('VectHare: Plugin getChunk failed');
        }

        return null;
    }

    /**
     * Update chunk text (plugin-only feature)
     */
    async updateChunkText(collectionId, hash, newText, settings) {
        if (!this.pluginAvailable) {
            throw new Error('Chunk text editing requires the Similharity plugin');
        }

        return this.pluginSearch.updateChunkText(collectionId, hash, newText, {
            ...settings, inference_request_args: settings.inference_request_args ?? getProviderSpecificParams(settings),
        });
    }

    /**
     * Update chunk metadata (plugin-only feature)
     */
    async updateChunkMetadata(collectionId, hash, metadata, settings) {
        if (!this.pluginAvailable) {
            throw new Error('Chunk metadata editing requires the Similharity plugin');
        }

        const response = await pluginRequest(`/chunks/${encodeURIComponent(hash)}/metadata`, { method: 'PATCH', body: {
                backend: 'vectra',
                collectionId: collectionId,
                metadata: metadata,
                source: settings.source || 'transformers',
                model: modelFromSettings(settings),
            } });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => 'No response body');
            throw new Error(`Failed to update chunk metadata: ${response.status} ${response.statusText} - ${errorBody}`);
        }

        return await response.json();
    }

    /**
     * Get collection statistics (plugin-only feature)
     * Falls back to basic count if plugin unavailable
     */
    async getStats(collectionId, settings) {
        if (this.pluginAvailable) {
            try {
                const response = await pluginRequest('/chunks/stats', { body: {
                        backend: 'vectra',
                        collectionId: collectionId,
                        source: settings.source || 'transformers',
                        model: modelFromSettings(settings),
                    } });

                if (response.ok) {
                    const data = await response.json();
                    return data.stats;
                }
            } catch (e) {
                console.warn('VectHare: Plugin getStats failed, using native fallback');
            }
        }

        // Fallback: just return count from hash list
        const hashes = await this.getSavedHashes(collectionId, settings);
        return {
            count: hashes.length,
            source: 'native',
        };
    }

    /**
     * Discover all collections on disk
     * Plugin provides this; native API requires probing
     */
    async discoverCollections(settings) {
        if (this.pluginAvailable) {
            try {
                const response = await pluginRequest('/collections');

                if (response.ok) {
                    const data = await response.json();
                    return (data.collections || []).map(c => ({
                        id: c.id,
                        source: c.source,
                        chunkCount: c.chunkCount || 0,
                        backend: c.backend || 'vectra',
                    }));
                }
            } catch (e) {
                console.warn('VectHare: Plugin discoverCollections failed');
            }
        }

        // No native way to list collections - return empty
        // Discovery will be handled by collection-loader probing known patterns
        return null;
    }
}
