/**
 * ============================================================================
 * QDRANT BACKEND (DIRECT REST API)
 * ============================================================================
 * Server-side Qdrant vector database operations using direct REST API calls.
 * Uses ONE main collection with payload filters for different data types.
 *
 * Why Direct REST instead of SDK?
 * - More transparent error handling
 * - Works better with various Qdrant setups
 * - Explicit control over headers and requests
 * - Better debugging capabilities
 *
 * Note: Qdrant Cloud may have CORS issues when accessed from browser.
 * This backend runs server-side so CORS is not an issue here.
 *
 * Multitenancy Strategy:
 * - ONE collection: "vecthare_main"
 * - Payload fields: type, sourceId, timestamp, etc.
 * - Filters for isolation: {type: "chat", sourceId: "chat_001"}
 *
 * @author VectHare
 * @version 3.3.0
 * ============================================================================
 */

/**
 * Qdrant Backend Manager
 * Manages Qdrant REST API connection and operations
 */
import { createHash } from 'node:crypto';

export const SHARED_COLLECTION = 'vecthare_multitenancy';
const DEFAULT_CONFIG = { host: '127.0.0.1', port: 6333, url: null, apiKey: null };
const REGISTRY_PREFIX = /^(?:qdrant:)?(?:transformers|openai|cohere|ollama|llamacpp|vllm|koboldcpp|webllm|bananabread|openrouter|electronhub|mistral|nomicai|palm|vertexai|togetherai|extras):/;

// A collection ID occupies exactly one REST path segment. In particular,
// URL parsing must not turn a non-shared name into the shared collection.
export function isValidQdrantName(value) {
    if (typeof value !== 'string') return false;
    const name = value.replace(REGISTRY_PREFIX, '');
    return !!name.trim() && name !== '.' && name !== '..' && !/[\\/%?#\p{Cc}]/u.test(name);
}

// Early VectHare clients stored the logical ID only in content_type.
// Use that field for both old and new shared points, even on deletes.
function tenantConditions(collectionName, filters) {
    const must = [];
    if (filters.type) must.push({ key: 'type', match: { value: filters.type } });
    if (filters.sourceId) {
        const key = collectionName === SHARED_COLLECTION ? 'content_type' : 'sourceId';
        must.push({ key, match: { value: filters.sourceId } });
    }
    if (filters.embeddingSource) must.push({ key: 'embeddingSource', match: { value: filters.embeddingSource } });
    return must;
}

function queryConditions(collectionName, filters) {
    const must = tenantConditions(collectionName, filters);
    if (filters.minImportance !== undefined) {
        must.push({
            key: 'importance',
            range: { gte: filters.minImportance }
        });
    }
    if (filters.timestampAfter !== undefined) {
        must.push({
            key: 'timestamp',
            range: { gte: filters.timestampAfter }
        });
    }
    if (filters.characterName) {
        must.push({
            key: 'characterName',
            match: { value: filters.characterName }
        });
    }
    if (filters.chatId) {
        must.push({
            key: 'chatId',
            match: { value: filters.chatId }
        });
    }
    if (filters.chunkGroup) {
        must.push({
            key: 'chunkGroup.name',
            match: { value: filters.chunkGroup }
        });
    }
    return must;
}

function normalizeHash(hash) {
    return typeof hash === 'string' && /^-?\d+$/.test(hash) && Number.isSafeInteger(Number(hash)) ? Number(hash) : hash;
}

export class QdrantBackend {
    constructor() {
        this.baseUrl = null;
        this.apiKey = null;
        this.pendingCollections = new Map();
        this.config = { ...DEFAULT_CONFIG };
    }

    isSharedCollection(name) {
        return typeof name === 'string' && name.replace(REGISTRY_PREFIX, '') === SHARED_COLLECTION;
    }

    /** Strip registry prefixes without truncating IDs such as vh:chat:abc. */
    _parseCollectionName(collectionName) {
        if (!isValidQdrantName(collectionName)) throw new Error('Invalid Qdrant collection name.');
        return collectionName.replace(REGISTRY_PREFIX, '');
    }

    /**
     * Build headers for Qdrant API requests
     */
    _getHeaders() {
        const headers = {
            'Content-Type': 'application/json',
        };
        if (this.apiKey) {
            headers['api-key'] = this.apiKey;
        }
        return headers;
    }

    /**
     * Qdrant point IDs are global within a collection. A content hash alone is
     * therefore not unique in our shared-collection multitenancy layout.
     * Generate a stable UUID-shaped ID from the tenant and content hash while
     * retaining the original hash in the payload for VectHare compatibility.
     */
    _getPointId(hash, tenantMetadata = {}) {
        const tenantKey = [
            tenantMetadata.type || 'chat',
            tenantMetadata.sourceId || 'unknown',
            tenantMetadata.embeddingSource || 'transformers',
            String(hash),
        ].join('\u0000');
        const hex = createHash('sha256').update(tenantKey).digest('hex').slice(0, 32);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    /**
     * Make a request to Qdrant API with retry logic
     * @param {string} method - HTTP method
     * @param {string} endpoint - API endpoint
     * @param {object|null} body - Request body
     * @param {number} maxRetries - Maximum retry attempts for transient failures
     */
    async _request(method, endpoint, body = null, maxRetries = 3) {
        const url = `${this.baseUrl}${endpoint}`;

        let lastError;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            // A controller cannot be reused after an abort. Give every retry
            // its own timeout and signal.
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 60000);
            const options = {
                method,
                headers: this._getHeaders(),
                signal: controller.signal,
            };
            if (body !== null) {
                options.body = JSON.stringify(body);
            }

            try {
                const response = await fetch(url, options);

                if (!response.ok) {
                    const errorText = await response.text();
                    let errorMessage;
                    try {
                        const errorJson = JSON.parse(errorText);
                        errorMessage = errorJson.status?.error || errorJson.message || errorText;
                    } catch {
                        errorMessage = errorText;
                    }

                    // Check if error is retryable (5xx errors, 429 rate limit)
                    const isRetryable = response.status >= 500 || response.status === 429;
                    if (isRetryable && attempt < maxRetries) {
                        const delay = Math.min(1000 * Math.pow(2, attempt), 10000); // Exponential backoff, max 10s
                        console.warn(`[Qdrant] ${method} ${endpoint} failed (${response.status}), retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`);
                        await new Promise(resolve => setTimeout(resolve, delay));
                        continue;
                    }

                    throw Object.assign(new Error('Qdrant ' + method + ' ' + endpoint + ' failed: ' + response.status + ' ' + errorMessage), { status: response.status });
                }

                // Some endpoints return empty response
                const text = await response.text();
                return text ? JSON.parse(text) : null;

            } catch (error) {
                lastError = error;

                // Network errors (ECONNREFUSED, timeout, etc.) are retryable
                const isNetworkError = error.name === 'TypeError' ||
                    error.name === 'AbortError' ||
                    error.message?.includes('fetch failed') ||
                    error.message?.includes('ECONNREFUSED') ||
                    error.message?.includes('ETIMEDOUT');

                if (isNetworkError && attempt < maxRetries) {
                    const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
                    console.warn(`[Qdrant] Network error, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries}): ${error.message}${error.cause ? ` (Cause: ${error.cause})` : ''}`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }

                throw error;
            } finally {
                // Ensure timeout is cleared on success or error thrown
                clearTimeout(timeoutId);
            }
        }

        throw lastError;
    }

    /**
     * Initialize Qdrant connection
     * @param {object} config - Configuration { host, port, url, apiKey }
     */
    async initialize(config = {}) {
        // Switching to a local host must also drop any previous cloud key.
        this.config = { ...DEFAULT_CONFIG, ...config };
        this.apiKey = this.config.apiKey || null;

        // Build base URL
        if (this.config.url) {
            // Cloud or custom URL - remove trailing slash
            this.baseUrl = this.config.url.replace(/\/+$/, '');
        } else {
            // Local instance
            this.baseUrl = `http://${this.config.host}:${this.config.port}`;
        }

        // Test connectivity without touching unrelated collections or rebuilding
        // every payload index on each browser connection.
        await this._request('GET', '/collections', null, 0);
    }

    /**
     * Health check
     * @returns {Promise<boolean>}
     */
    async healthCheck() {
        try {
            if (!this.baseUrl) return false;
            await this._request('GET', '/collections', null, 0);
            return true;
        } catch (error) {
            console.error('[Qdrant] Health check failed:', error.message);
            return false;
        }
    }

    /**
     * Ensure collection exists with proper schema and payload indexes
     * @param {string} collectionName - Collection name
     * @param {number} vectorSize - Vector dimension (e.g., 768)
     */
    async ensureCollection(collectionName, vectorSize = 768) {
        collectionName = this._parseCollectionName(collectionName);
        // Concurrent inserts into a new collection share one creation attempt.
        let pending = this.pendingCollections.get(collectionName);
        if (!pending) {
            pending = this._ensureCollection(collectionName, vectorSize).finally(() => this.pendingCollections.delete(collectionName));
            this.pendingCollections.set(collectionName, pending);
        }
        const dimension = await pending;
        if (dimension && dimension !== vectorSize) {
            throw new Error('Qdrant vector dimension mismatch, expected dim: ' + dimension + ', got ' + vectorSize);
        }
    }

    async _ensureCollection(name, size) {
        const endpoint = '/collections/' + name;
        try {
            const info = await this._request('GET', endpoint);
            return info.result?.config?.params?.vectors?.size;
        } catch (error) {
            if (error.status !== 404) throw error;
        }
        try {
            await this._request('PUT', endpoint, { vectors: { size, distance: 'Cosine' } });
        } catch (error) {
            if (error.status !== 409) throw error;
            const info = await this._request('GET', endpoint);
            return info.result?.config?.params?.vectors?.size;
        }
        await this.createPayloadIndexes(name);
        return size;
    }

    /**
     * Create payload indexes for filterable fields
     * @param {string} collectionName - Collection name
     */
    async createPayloadIndexes(collectionName) {
        // Both callers have already resolved the physical Qdrant name.
        // Fields that need indexes for filtering
        // Tenant fields use { type: 'keyword', is_tenant: true } for optimized multitenancy
        // Regular fields use simple type string
        const indexConfigs = [
            // TENANT FIELDS (is_tenant: true for optimized multitenancy)
            { field: 'type', schema: { type: 'keyword', is_tenant: true } },
            { field: 'content_type', schema: 'keyword' },
            { field: 'sourceId', schema: { type: 'keyword', is_tenant: true } },
            // REGULAR KEYWORD FIELDS
            { field: 'embeddingSource', schema: 'keyword' },
            { field: 'embeddingModel', schema: 'keyword' },
            { field: 'characterName', schema: 'keyword' },
            { field: 'chatId', schema: 'keyword' },
            { field: 'keywords', schema: 'keyword' },
            // TEXT FIELDS (for full-text search)
            { field: 'text', schema: 'text' },
            // INTEGER FIELDS
            { field: 'hash', schema: 'integer' },
            { field: 'timestamp', schema: 'integer' },
            { field: 'importance', schema: 'integer' },
        ];

        for (const { field, schema } of indexConfigs) {
            try {
                await this._request('PUT', `/collections/${collectionName}/index`, {
                    field_name: field,
                    field_schema: schema,
                });
                const schemaType = typeof schema === 'object' ? `${schema.type}${schema.is_tenant ? ' (tenant)' : ''}` : schema;
                console.log(`[Qdrant] Created index for ${field} (${schemaType})`);
            } catch (error) {
                // Index might already exist, that's fine
                if (!error.message?.includes('already exists') && !error.message?.includes('409')) {
                    console.warn(`[Qdrant] Failed to create index for ${field}:`, error.message);
                }
            }
        }
    }

    /**
     * Ensure payload indexes exist on an existing collection
     * @param {string} collectionName - Collection name
     */
    async ensurePayloadIndexes(collectionName) {
        try {
            collectionName = this._parseCollectionName(collectionName);
            const collections = await this._request('GET', '/collections');
            const exists = collections.result?.collections?.some(c => c.name === collectionName);
            if (exists) {
                await this.createPayloadIndexes(collectionName);
                console.log(`[Qdrant] Ensured payload indexes for ${collectionName}`);
            }
        } catch (error) {
            console.error(`[Qdrant] Failed to ensure indexes for ${collectionName}:`, error.message);
        }
    }

    /**
     * Insert vector items into collection (MULTITENANCY)
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {Array} items - Items with {hash, text, vector, metadata}
     * @param {object} tenantMetadata - Tenant info {type, sourceId, embeddingSource}
     * @returns {Promise<void>}
     */
    async insertVectors(collectionName, items, tenantMetadata = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        if (items.length === 0) return;

        const mainCollection = this._parseCollectionName(collectionName);
        if (mainCollection === SHARED_COLLECTION && !tenantMetadata.sourceId) {
            throw new Error('Shared Qdrant inserts require a sourceId');
        }

        // Validate all items have vectors
        const missingVectors = items.filter(item => !item.vector || !Array.isArray(item.vector));
        if (missingVectors.length > 0) {
            throw new Error(`[Qdrant] ${missingVectors.length} items are missing vectors. Hashes: ${missingVectors.slice(0, 5).map(i => i.hash).join(', ')}${missingVectors.length > 5 ? '...' : ''}`);
        }

        // Get expected dimension from first vector
        const expectedDimension = items[0].vector.length;
        if (expectedDimension === 0) {
            throw new Error('[Qdrant] First item has empty vector (dimension 0)');
        }

        // Validate all vectors have the same dimension
        const mismatchedItems = items.filter(item => item.vector.length !== expectedDimension);
        if (mismatchedItems.length > 0) {
            const examples = mismatchedItems.slice(0, 3).map(i => `hash ${i.hash}: ${i.vector.length}`).join(', ');
            throw new Error(`[Qdrant] Vector dimension mismatch. Expected ${expectedDimension}, but found: ${examples}${mismatchedItems.length > 3 ? '...' : ''} (${mismatchedItems.length} total mismatches)`);
        }

        await this.ensureCollection(collectionName, expectedDimension);

        // Format points for Qdrant with multitenancy payload
        // NOTE: Spread item.metadata FIRST so critical fields can override it
        // Point IDs are tenant-aware UUIDs; the original numeric hash remains
        // available in the payload for VectHare's API and filters.
        const points = items.map(item => ({
            id: this._getPointId(normalizeHash(item.hash), tenantMetadata),
            vector: item.vector,
            payload: {
                // ===== SPREAD ADDITIONAL METADATA FIRST (so it can be overridden) =====
                ...(item.metadata || {}),

                // ===== CORE FIELDS (override metadata) =====
                text: item.text,
                hash: normalizeHash(item.hash),
                index: item.index ?? item.metadata?.index,
                ...(mainCollection === SHARED_COLLECTION ? { content_type: tenantMetadata.sourceId } : {}),

                // ===== MULTITENANCY FIELDS (CRITICAL - must not be overwritten) =====
                type: tenantMetadata.type || 'chat',
                sourceId: tenantMetadata.sourceId || 'unknown',
                embeddingSource: tenantMetadata.embeddingSource || 'transformers',
                embeddingModel: tenantMetadata.embeddingModel || '',

                // ===== TIMESTAMPS (for temporal decay) =====
                timestamp: item.metadata?.timestamp ?? Date.now(),
                messageIndex: item.metadata?.messageIndex,

                // ===== LEGACY VECTHARE FEATURES =====
                importance: item.importance ?? item.metadata?.importance ?? 100,
                keywords: item.keywords ?? item.metadata?.keywords ?? [],
                customWeights: item.customWeights ?? item.metadata?.customWeights ?? {},
                disabledKeywords: item.disabledKeywords ?? item.metadata?.disabledKeywords ?? [],
                chunkGroup: item.chunkGroup ?? item.metadata?.chunkGroup ?? null,
                conditions: item.conditions ?? item.metadata?.conditions ?? null,
                summary: item.summary ?? item.metadata?.summary ?? null,
                isSummaryChunk: item.isSummaryChunk ?? item.metadata?.isSummaryChunk ?? false,
                parentHash: item.parentHash ?? item.metadata?.parentHash ?? null,

                // ===== CHAT-SPECIFIC =====
                speaker: item.metadata?.speaker,
                sceneTitle: item.metadata?.sceneTitle,
                sceneIndex: item.metadata?.sceneIndex,
                sceneStart: item.metadata?.sceneStart,
                sceneEnd: item.metadata?.sceneEnd,

                // ===== LOREBOOK-SPECIFIC =====
                entryName: item.metadata?.entryName,
                lorebookId: item.metadata?.lorebookId,

                // ===== CHARACTER-SPECIFIC =====
                characterName: item.metadata?.characterName,
                fieldName: item.metadata?.fieldName,

                // ===== DOCUMENT-SPECIFIC =====
                documentName: item.metadata?.documentName,
                url: item.metadata?.url,
                scrapeDate: item.metadata?.scrapeDate,
            },
        }));

        // Upsert points (PUT with wait=true for reliability)
        await this._request('PUT', `/collections/${mainCollection}/points?wait=true`, {
            points: points,
        });

        console.log(`[Qdrant] Inserted ${items.length} vectors into ${mainCollection} (type: ${tenantMetadata.type}, sourceId: ${tenantMetadata.sourceId})`);
    }

    /**
     * Query collection for similar vectors (MULTITENANCY)
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {number[]} queryVector - Query vector
     * @param {number} topK - Number of results
     * @param {object} filters - Payload filters {type, sourceId, minImportance, timestampAfter, etc.}
     * @returns {Promise<Array>} Results with {hash, text, score, metadata}
     */
    async queryCollection(collectionName, queryVector, topK = 10, filters = {}, options = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            const must = queryConditions(mainCollection, filters);

            // Build search payload
            const searchPayload = {
                vector: queryVector,
                limit: topK,
                with_payload: true,
                with_vector: options.includeVectors === true,
                score_threshold: options.threshold,
            };

            // Add filters if any
            if (must.length > 0) {
                searchPayload.filter = { must };
            }

            // Search
            const response = await this._request('POST', `/collections/${mainCollection}/points/search`, searchPayload);

            // Format results
            return (response.result || []).map(result => ({
                hash: result.payload.hash,
                text: result.payload.text,
                score: result.score,
                metadata: result.payload,
                ...(options.includeVectors ? { vector: result.vector } : {}),
            }));
        } catch (error) {
            if (error.status === 404) return [];
            console.error(`[Qdrant] Query failed for ${mainCollection}:`, error.message);
            throw error;
        }
    }

    /**
     * Native hybrid query combining vector similarity and keyword matching (QDRANT OPTIMIZED)
     * Uses Qdrant's built-in full-text search capabilities for better performance
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {number[]} queryVector - Query vector for semantic search
     * @param {string[]} keywords - Keywords for full-text matching (BM25-like)
     * @param {number} topK - Number of results to return
     * @param {object} options - Query options
     *   - vectorWeight: Weight for vector similarity (0-1, default: 0.5)
     *   - keywordWeight (or textWeight): Weight for keyword matching (0-1, default: 0.5)
     *   - fusionMethod: 'rrf' or 'weighted' (default: 'rrf')
     *   - rrfK: RRF constant (default: 60)
     *   - keywordBoost: Multiplier for keyword matches (default: 1.5)
     * @param {object} filters - Payload filters {type, sourceId, etc.}
     * @returns {Promise<Array>} Hybrid search results with {hash, text, score, metadata, debug}
     */
    async hybridQuery(collectionName, queryVector, keywords = [], topK = 10, options = {}, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        const mainCollection = this._parseCollectionName(collectionName);
        const vectorWeight = options.vectorWeight ?? 0.5;
        const terms = [...new Set(keywords.map(k => k.trim().toLowerCase()).filter(Boolean))];
        const keywordWeight = terms.length ? options.keywordWeight ?? options.textWeight ?? 0.5 : 0;
        if (!keywordWeight) return this.queryCollection(collectionName, queryVector, topK, filters);

        const [vectors, lexical] = await Promise.all([
            vectorWeight ? this.queryCollection(collectionName, queryVector, topK * 2, filters, { threshold: 0.1 }) : [],
            this._keywordSearch(mainCollection, terms, filters, options.keywordBoost ?? 1.5),
        ]);
        return this._fuseResults(vectors, lexical, {
            method: options.fusionMethod || 'rrf', vectorWeight, keywordWeight,
            rrfK: Math.max(1, Number(options.rrfK) || 60), topK,
        });
    }

    async _keywordSearch(name, terms, filters, boost) {
        const filter = {
            must: queryConditions(name, filters),
            should: [
                ...terms.map(text => ({ key: 'text', match: { text } })),
                { key: 'keywords', match: { any: terms } },
            ],
        };
        const rows = [];
        let offset;
        // Bound broad common-word scans at 1,000 candidates.
        for (let page = 0; page < 4; page++) {
            let response;
            try {
                response = await this._request('POST', '/collections/' + name + '/points/scroll', {
                    limit: 250, with_payload: true, with_vector: false, filter, offset,
                });
            } catch (error) {
                if (error.status === 404) return [];
                throw error;
            }
            for (const { payload } of response.result?.points || []) {
                const text = (payload.text || '').toLowerCase();
                const tags = new Set((Array.isArray(payload.keywords) ? payload.keywords : [])
                    .map(k => String(k?.text ?? k).toLowerCase()));
                const hits = terms.filter(word => text.includes(word) || tags.has(word)).length;
                if (hits) rows.push({
                    hash: payload.hash, text: payload.text, metadata: payload,
                    keywordScore: Math.min(1, hits / terms.length * boost), matchedKeywords: hits,
                });
            }
            offset = response.result?.next_page_offset;
            if (offset == null) break;
        }
        // Scroll order is point ID, never a measure of lexical relevance.
        return rows.sort((a, b) => b.matchedKeywords - a.matchedKeywords ||
            String(a.hash).localeCompare(String(b.hash)));
    }

    /**
     * Fuse vector and keyword search results using RRF or weighted combination
     * @param {Array} vectorResults - Results from vector search
     * @param {Array} keywordResults - Results from keyword search
     * @param {object} options - Fusion options {method, vectorWeight, keywordWeight, rrfK, topK}
     * @returns {Array} Fused results sorted by combined score
     */
    _fuseResults(vectorResults, keywordResults, options) {
        const { method, vectorWeight, keywordWeight, rrfK, topK } = options;

        // Create hash map for merging results
        const resultsMap = new Map();

        // Add vector results
        vectorResults.forEach((result, index) => {
            resultsMap.set(result.hash, {
                ...result,
                vectorRank: index + 1,
                vectorScore: result.vectorScore || result.score,
                keywordScore: 0,
                keywordRank: Infinity,
            });
        });

        // Merge keyword results
        keywordResults.forEach((result, index) => {
            if (resultsMap.has(result.hash)) {
                const existing = resultsMap.get(result.hash);
                existing.keywordScore = result.keywordScore;
                existing.keywordRank = index + 1;
                existing.matchedKeywords = result.matchedKeywords;
            } else {
                resultsMap.set(result.hash, {
                    ...result,
                    vectorScore: 0,
                    vectorRank: Infinity,
                    keywordScore: result.keywordScore,
                    keywordRank: index + 1,
                });
            }
        });

        // Calculate fused scores
        const fusedResults = Array.from(resultsMap.values()).map(result => {
            let fusedScore, rawRrfScore;

            if (method === 'rrf') {
                // Reciprocal Rank Fusion (RRF)
                const vectorRRF = 1 / (rrfK + result.vectorRank);
                const keywordRRF = 1 / (rrfK + result.keywordRank);
                rawRrfScore = vectorWeight * vectorRRF + keywordWeight * keywordRRF;
                // Raw RRF is at most 1/(k+1). Scale each rank by its actual
                // evidence so VectHare's 0..1 thresholds remain meaningful.
                const available = (vectorResults.length ? vectorWeight : 0) + (keywordResults.length ? keywordWeight : 0);
                fusedScore = (rrfK + 1) * (vectorWeight * vectorRRF * result.vectorScore
                    + keywordWeight * keywordRRF * result.keywordScore) / (available || 1);
            } else {
                // Weighted linear combination
                fusedScore = (vectorWeight * result.vectorScore) + (keywordWeight * result.keywordScore);
            }

            return {
                hash: result.hash,
                text: result.text,
                score: fusedScore,
                metadata: result.metadata,
                debug: {
                    vectorScore: result.vectorScore,
                    keywordScore: result.keywordScore,
                    vectorRank: result.vectorRank,
                    keywordRank: result.keywordRank,
                    matchedKeywords: result.matchedKeywords || 0,
                    fusionMethod: method,
                    rawRrfScore,
                },
            };
        });

        // Sort by fused score and return top K
        return fusedResults
            .sort((a, b) => b.score - a.score)
            .slice(0, topK);
    }

    /**
     * List all items in a collection (MULTITENANCY)
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {object} filters - Payload filters {type, sourceId}
     * @param {object} options - Options { includeVectors }
     * @returns {Promise<Array>} Array of items with {hash, text, metadata, vector?}
     */
    async listItems(collectionName, filters = {}, options = {}) {
        const page = await this.listPage(collectionName, filters, { ...options, limit: Number.MAX_SAFE_INTEGER });
        return page.items;
    }

    /** Return numeric offset pagination and an optional opaque Qdrant cursor. */
    async listPage(collectionName, filters = {}, options = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        // Discovery already has the exact database name from /collections.
        const name = options.physicalName ? collectionName : this._parseCollectionName(collectionName);
        const { limit = 100, offset = 0, hashesOnly, includeVectors } = options;
        const must = tenantConditions(name, filters);
        const filter = must.length ? { must } : undefined;
        const items = [];
        const endpoint = '/collections/' + name + '/points/';
        let cursor = options.cursor;
        let skipped = cursor == null ? 0 : offset;
        try {
            do {
                const skip = skipped < offset;
                const count = skip ? offset - skipped : limit - items.length;
                const response = await this._request('POST', endpoint + 'scroll', {
                    limit: Math.min(count, includeVectors && !skip ? 100 : 1000),
                    with_payload: skip ? false : hashesOnly ? { include: ['hash'] } : options.fields || true,
                    with_vector: !!includeVectors && !skip && !hashesOnly,
                    filter, offset: cursor,
                });
                const points = response.result?.points || [];
                if (skip) skipped += points.length;
                else for (const { payload, vector } of points) {
                    items.push(hashesOnly ? { hash: payload.hash } : {
                        hash: payload.hash, text: payload.text, index: payload.index, metadata: payload,
                        vector: includeVectors ? vector : undefined,
                    });
                }
                const next = response.result?.next_page_offset;
                if (next != null && (next === cursor || !points.length)) throw new Error('Qdrant pagination stalled.');
                cursor = next;
            } while (cursor != null && items.length < limit);
            const hasMore = cursor != null;
            const total = hasMore
                ? (await this._request('POST', endpoint + 'count', { exact: true, filter })).result.count
                : skipped + items.length;
            return { items, total, offset, limit, hasMore, nextCursor: cursor ?? undefined };
        } catch (error) {
            if (error.status === 404) return { items: [], total: 0, limit, offset, hasMore: false };
            throw error;
        }
    }

    /** Return the hashes without transferring vectors or chunk text. */
    async getSavedHashes(collectionName, filters = {}) {
        const items = await this.listItems(collectionName, filters, { hashesOnly: true });
        return items.map(item => item.hash);
    }

    /**
     * Delete specific items by hash (MULTITENANCY)
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {number[]} hashes - Hashes to delete
     * @param {object} filters - Optional tenant filters
     * @returns {Promise<void>}
     */
    async deleteVectors(collectionName, hashes, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        if (hashes.length === 0) return;

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            const must = [
                { key: 'hash', match: { any: hashes.map(normalizeHash) } },
                ...tenantConditions(mainCollection, filters),
            ];

            await this._request('POST', `/collections/${mainCollection}/points/delete?wait=true`, {
                filter: { must },
            });

            console.log(`[Qdrant] Deleted ${hashes.length} items from ${mainCollection}`);
        } catch (error) {
            console.error(`[Qdrant] Delete failed for ${mainCollection}:`, error.message);
            throw error;
        }
    }

    /**
     * Re-key legacy hash-ID points to tenant-aware IDs. This is idempotent and
     * can be previewed without writing by passing dryRun=true.
     */
    async migrateLegacyPointIds(collectionName = 'vecthare_main', { dryRun = true } = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        const mainCollection = this._parseCollectionName(collectionName);
        const collections = await this._request('GET', '/collections');
        if (!collections.result?.collections?.some(collection => collection.name === mainCollection)) {
            return { collection: mainCollection, scanned: 0, migrated: 0, dryRun };
        }

        let offset = null;
        let scanned = 0;
        const legacyPoints = [];
        do {
            const body = { limit: 256, with_payload: true, with_vector: true };
            if (offset !== null) body.offset = offset;
            const response = await this._request('POST', `/collections/${mainCollection}/points/scroll`, body);
            const points = response.result?.points || [];
            scanned += points.length;
            for (const point of points) {
                const payload = point.payload || {};
                if (payload.hash === undefined || payload.hash === null) continue;
                const tenant = mainCollection === SHARED_COLLECTION && payload.content_type
                    ? { ...payload, sourceId: payload.content_type } : payload;
                const expectedId = this._getPointId(payload.hash, tenant);
                if (String(point.id).toLowerCase() !== expectedId) {
                    legacyPoints.push({ ...point, expectedId });
                }
            }
            offset = response.result?.next_page_offset;
        } while (offset !== null && offset !== undefined);

        if (!dryRun && legacyPoints.length > 0) {
            for (let index = 0; index < legacyPoints.length; index += 100) {
                const batch = legacyPoints.slice(index, index + 100);
                await this._request('PUT', `/collections/${mainCollection}/points?wait=true`, {
                    points: batch.map(point => ({
                        id: point.expectedId,
                        vector: point.vector,
                        payload: point.payload,
                    })),
                });
                await this._request('POST', `/collections/${mainCollection}/points/delete?wait=true`, {
                    points: batch.map(point => point.id),
                });
            }
        }

        return {
            collection: mainCollection,
            scanned,
            migrated: legacyPoints.length,
            dryRun,
        };
    }

    /**
     * Purge collection for a specific source (MULTITENANCY)
     * Deletes all points matching type and sourceId filters
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {object} filters - Payload filters {type, sourceId}
     * @returns {Promise<void>}
     */
    async purgeCollection(collectionName, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            // Check if collection exists
            const collections = await this._request('GET', '/collections');
            const exists = collections.result?.collections?.some(c => c.name === mainCollection);
            if (!exists) {
                return;
            }

            // Build filter conditions
            const must = tenantConditions(mainCollection, filters);

            if (must.length === 0) {
                console.warn('[Qdrant] No filters provided to purgeCollection - use purgeAll() instead');
                return;
            }

            // Delete points by filter
            await this._request('POST', `/collections/${mainCollection}/points/delete?wait=true`, {
                filter: { must }
            });

            console.log(`[Qdrant] Purged ${mainCollection} (type: ${filters.type}, sourceId: ${filters.sourceId})`);
        } catch (error) {
            if (error.message?.includes('404')) {
                return;
            }
            console.error(`[Qdrant] Purge failed for ${mainCollection}:`, error.message);
            throw error;
        }
    }

    /**
     * Purge entire vecthare_main collection (MULTITENANCY)
     * WARNING: Deletes ALL data from ALL sources
     * @returns {Promise<void>}
     */
    async purgeAll(collectionName = 'vecthare_main') {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            await this._request('DELETE', `/collections/${mainCollection}`);
            console.log(`[Qdrant] Purged entire collection: ${mainCollection}`);
        } catch (error) {
            if (error.message?.includes('404')) {
                return;
            }
            console.error(`[Qdrant] Purge all failed:`, error.message);
            throw error;
        }
    }

    // ========================================================================
    // ADDITIONAL METHODS REQUIRED BY PLUGIN ROUTER
    // ========================================================================



    async getCollections() {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        try {
            const collections = await this._request('GET', '/collections');
            return collections.result?.collections?.map(c => c.name) || [];
        } catch (error) {
            console.error(`[Qdrant] getCollections failed:`, error.message);
            throw error;
        }
    }

    /**
     * Get a single item by hash (MULTITENANCY)
     * @param {string} collectionName - Collection name (always "vecthare_main")
     * @param {number} hash - Item hash to find
     * @param {object} filters - Payload filters {type, sourceId}
     * @returns {Promise<object|null>} Item or null if not found
     */
    async getItem(collectionName, hash, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            const must = [
                { key: 'hash', match: { value: normalizeHash(hash) } },
                ...tenantConditions(mainCollection, filters),
            ];

            const response = await this._request('POST', `/collections/${mainCollection}/points/scroll`, {
                filter: { must },
                limit: 1,
                with_payload: true,
                with_vector: true,
            });

            const points = response.result?.points || [];
            if (points.length === 0) {
                return null;
            }

            const p = points[0];
            return {
                pointId: p.id,
                hash: p.payload.hash,
                text: p.payload.text,
                vector: p.vector,
                metadata: p.payload,
            };
        } catch (error) {
            console.error(`[Qdrant] getItem failed:`, error.message);
            throw error;
        }
    }

    /**
     * Update an item, retaining the original until the replacement is stored.
     * @param {string} collectionName - Collection name
     * @param {number} hash - Item hash to update
     * @param {object} updates - Updated fields {text?, hash?, vector?, ...metadata}
     * @param {object} filters - Multitenancy filters {type, sourceId}
     * @returns {Promise<number|string>} The stored hash, including its original type on stable edits.
     */
    async updateItem(collectionName, hash, updates, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        // Get existing item
        const existing = await this.getItem(collectionName, hash, filters);
        if (!existing) {
            throw new Error(`Item with hash ${hash} not found`);
        }

        if (updates.vector && existing.vector && updates.vector.length !== existing.vector.length) {
            throw new Error('Embedding dimensions do not match the index.');
        }
        const newHash = updates.hash == null ? existing.hash : normalizeHash(updates.hash);
        const { type, sourceId, embeddingSource, embeddingModel } = existing.metadata;
        const tenant = { type, sourceId, embeddingSource, embeddingModel, ...filters };
        const replacement = {
            hash: newHash,
            text: updates.text ?? existing.text,
            vector: updates.vector ?? existing.vector,
            metadata: { ...existing.metadata, ...updates.metadata },
        };

        // Keep legacy point IDs on same-hash edits so they cannot create
        // duplicates before the user runs the optional point ID migration.
        if (newHash === existing.hash) {
            const payload = { ...replacement.metadata, text: replacement.text, hash: existing.hash };
            for (const key of ['type', 'sourceId', 'content_type', 'embeddingSource', 'embeddingModel']) {
                payload[key] = existing.metadata[key];
            }
            await this._request('PUT', `/collections/${this._parseCollectionName(collectionName)}/points?wait=true`, {
                points: [{ id: existing.pointId, vector: replacement.vector, payload }],
            });
            return existing.hash;
        }

        // A failed embedding or upsert must leave the original point intact.
        await this.insertVectors(collectionName, [replacement], tenant);
        await this.deleteVectors(collectionName, [existing.hash], tenant);
        return newHash;
    }

    /** Update metadata without changing the stored text, vector or tenant. */
    async updateItemMetadata(collectionName, hash, metadata, filters = {}) {
        await this.updateItem(collectionName, hash, { metadata }, filters);
    }

    /**
     * Query vectors with threshold filtering (alias for queryCollection)
     * @param {string} collectionName - Collection name
     * @param {number[]} queryVector - Query vector
     * @param {number} topK - Number of results
     * @param {number} threshold - Minimum score threshold
     * @param {object} filters - Payload filters
     * @returns {Promise<Array>} Results above threshold
     */
    async queryVectors(collectionName, queryVector, topK, threshold, filters = {}, options = {}) {
        const results = await this.queryCollection(collectionName, queryVector, topK, filters, { ...options, threshold });
        // Filter by threshold
        return results.filter(r => r.score >= threshold);
    }

    /**
     * Get collection statistics (MULTITENANCY)
     * @param {string} collectionName - Collection name
     * @param {object} filters - Payload filters {type, sourceId}
     * @returns {Promise<object>} Statistics object
     */
    async getCollectionStats(collectionName, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');

        const mainCollection = this._parseCollectionName(collectionName);

        try {
            // Check if collection exists
            const collections = await this._request('GET', '/collections');
            const exists = collections.result?.collections?.some(c => c.name === mainCollection);
            if (!exists) {
                return {
                    chunkCount: 0,
                    totalCharacters: 0,
                    totalTokens: 0,
                    storageSize: 0,
                    embeddingDimensions: 0,
                    avgChunkSize: 0,
                    messageCount: 0,
                    sources: {},
                    backend: 'qdrant',
                };
            }

            // Get collection info from Qdrant
            const collectionInfo = await this._request('GET', `/collections/${mainCollection}`);
            const totalPoints = collectionInfo.result?.points_count || 0;
            const vectorSize = collectionInfo.result?.config?.params?.vectors?.size || 0;

            // Get items matching filters to calculate stats
            const items = await this.listItems(collectionName, filters, { includeVectors: false });

            let totalCharacters = 0;
            let totalTokens = 0;
            const sources = {};
            const messageHashes = new Set();

            for (const item of items) {
                const text = item.text || '';
                totalCharacters += text.length;
                totalTokens += Math.ceil(text.length / 4); // Rough estimate

                const src = item.metadata?.embeddingSource || 'unknown';
                sources[src] = (sources[src] || 0) + 1;

                if (item.metadata?.originalMessageHash) {
                    messageHashes.add(item.metadata.originalMessageHash);
                }
            }

            return {
                chunkCount: items.length,
                totalPoints: mainCollection === SHARED_COLLECTION ? items.length : totalPoints,
                totalCharacters,
                totalTokens,
                storageSize: 0, // Qdrant doesn't expose this easily
                embeddingDimensions: vectorSize,
                avgChunkSize: items.length > 0 ? Math.round(totalCharacters / items.length) : 0,
                messageCount: messageHashes.size,
                sources,
                backend: 'qdrant',
            };
        } catch (error) {
            console.error(`[Qdrant] getCollectionStats failed:`, error.message);
            throw error;
        }
    }

    /**
     * Check if a chunk with given message IDs already exists (duplicate detection)
     * Like st-qdrant-memory's chunkExists function
     * @param {string} collectionName - Collection name
     * @param {string[]} messageIds - Array of message IDs to check
     * @param {object} filters - Multitenancy filters
     * @returns {Promise<boolean>} True if any chunk contains these message IDs
     */
    async chunkExists(collectionName, messageIds, filters = {}) {
        if (!this.baseUrl) throw new Error('Qdrant not initialized');
        if (!messageIds || messageIds.length === 0) return false;

        collectionName = this._parseCollectionName(collectionName);
        const mainCollection = collectionName;

        try {
            // Build OR conditions for message ID matching
            const should = messageIds.map(id => ({
                key: 'messageIds',
                match: { text: String(id) }
            }));

            // Also add type/sourceId filters as must conditions
            const must = tenantConditions(mainCollection, filters);

            const filter = { should };
            if (must.length > 0) {
                filter.must = must;
            }

            const response = await this._request('POST', `/collections/${mainCollection}/points/scroll`, {
                filter,
                limit: 1,
                with_payload: false,
                with_vector: false,
            });

            return (response.result?.points?.length || 0) > 0;
        } catch (error) {
            console.error(`[Qdrant] chunkExists failed:`, error.message);
            throw error;
        }
    }
}

// Export singleton instance
const qdrantBackend = new QdrantBackend();
export default qdrantBackend;
