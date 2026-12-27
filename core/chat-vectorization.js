/**
 * ============================================================================
 * VECTHARE CHAT VECTORIZATION
 * ============================================================================
 * Core logic for vectorizing chat messages and retrieving relevant context
 *
 * @author Coneja Chibi
 * @version 2.3.0-alpha
 * ============================================================================
 */

import { getCurrentChatId, is_send_press, setExtensionPrompt, substituteParams, extension_prompts, extension_prompt_types } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { getStringHash as calculateHash, waitUntilCondition } from '../../../../utils.js';
import { extractChatKeywords, extractBM25Keywords, queryHasKeyword } from './keyword-boost.js';
import { cleanText } from './text-cleaning.js';
import {
    getSavedHashes,
    insertVectorItems,
    queryMultipleCollections,
} from './core-vector-api.js';
import { resolveCollectionSettings } from './collection-runtime.js';
import { isBackendAvailable } from '../backends/backend-manager.js';
import { applyDecayToResults, applySceneAwareDecay } from './temporal-decay.js';
import { isChunkDisabledByScene } from './scenes.js';
import { chatSyncTarget, registerCollection, getCollectionRegistry } from './collection-loader.js';
import { tagChatCollection } from './chat-cleanup.js';
import {
    isCollectionEnabled,
    filterActiveCollections,
    getChatCollectionPolicy,
    applyChatCollectionPolicy,
} from './collection-metadata.js';
import { progressTracker } from '../ui/progress-tracker.js';
import { buildSearchContext, filterChunksByConditions, processChunkLinks } from './conditional-activation.js';
import { getChunkMetadata, getCollectionMeta } from './collection-metadata.js';
import { processChunkGroups, mergeVirtualLinks } from './chunk-groups.js';
import { retrievalRun } from './retrieval-run.js';
import { clearSearchDebug, createDebugData, setLastSearchDebug, addTrace, recordChunkFate } from '../ui/search-debug.js';
import { LRUCache } from '../utils/data-structures.js';
import '../../../../../script.js'; // side effects only
import { normalizeQueryDepth, EXTENSION_PROMPT_TAG, WORLD_INFO_PROMPT_TAG, HASH_CACHE_SIZE } from './constants.js';
import { dedupDefaults, estimateChunkTokens, isNamedChunk, resolveRetrievalBudgets, selectFinalChunks } from './retrieval-budget.js';
import { fuseCollectionResults } from './collection-fusion.js';
import { configureLogger, logger } from '../utils/logger.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    getChatUUID,
    buildChatCollectionId,
    buildLegacyChatCollectionId,
    getAllChatCollectionIds,
    parseCollectionId,
    parseRegistryKey,
} from './collection-ids.js';
import { pluginRequest } from '../backends/similharity-backend.js';

// Hash cache for performance
const hashCache = new LRUCache(HASH_CACHE_SIZE);

// Synchronization state
let syncController = null;

// Lore kept byte-identical between refreshes so the backend can reuse its prompt cache.
let stickyLore = null;
const DELTA_PROMPT_TAG = `${EXTENSION_PROMPT_TAG}_delta`;
const RECALL_PROMPT_TAG = `${EXTENSION_PROMPT_TAG}_recall`;

/** Forgets the sticky lore set (next generation selects it again). */
export function resetStickyLore() {
    stickyLore = null;
}

// ============================================================================
// RE-EXPORTS from collection-ids.js for backwards compatibility
// Other files importing from chat-vectorization.js will still work.
// ============================================================================

// Re-export getChatUUID (already imported above)
export { getChatUUID };

/**
 * Builds chat collection ID using the chat's unique UUID
 * Format: vecthare_chat_{charName}_{uuid}
 * @param {string} [chatUUID] Optional UUID override, otherwise uses current chat
 * @returns {string|null} Collection ID or null if no chat
 */
export function getChatCollectionId(chatUUID) {
    return buildChatCollectionId(chatUUID);
}

/**
 * Gets the legacy format collection ID for backwards compatibility
 * @param {string} [chatId] Optional chatId override, otherwise uses current chat
 * @returns {string|null} Legacy collection ID or null if no chat
 */
export function getLegacyChatCollectionId(chatId) {
    return buildLegacyChatCollectionId(chatId);
}

// Re-export getAllChatCollectionIds with adapted return format for backwards compat
export { getAllChatCollectionIds, parseCollectionId, parseRegistryKey };

/**
 * Gets the hash value for a string (with LRU caching)
 * @param {string} str Input string
 * @returns {number} Hash value
 */
function getStringHash(str) {
    const cached = hashCache.get(str);
    if (cached !== undefined) {
        return cached;
    }
    const hash = calculateHash(str);
    hashCache.set(str, hash);
    return hash;
}

/**
 * Gets message text without file attachments
 * Matches behavior of ST vectors extension for hash compatibility
 * @param {object} message Chat message object
 * @returns {string} Message text without attachment prefix
 */
function getTextWithoutAttachments(message) {
    const fileLength = message?.extra?.fileLength || 0;
    return String(message?.mes || '').substring(fileLength).trim();
}

/**
 * Prepares items for insertion by adding source metadata
 * @param {object[]} items Array of vector items
 * @returns {object[]} Items with source metadata added
 */
function prepareItemsForInsertion(items) {
    return items.map(item => ({
        ...item,
        metadata: {
            ...item.metadata,
            source: 'chat',
        }
    }));
}

/**
 * Groups messages according to chunking strategy
 *
 * HASH DESIGN NOTE: Hashes are calculated from combined text ONLY (not message indices).
 * This is INTENTIONAL semantic deduplication - identical text produces identical embeddings,
 * so storing duplicates would waste storage and query budget. Individual message IDs are
 * preserved in metadata.messageIds and metadata.messageHashes for injection lookup.
 * DO NOT add message indices to hash calculation - it would break incremental sync and
 * disable deduplication with no functional benefit.
 *
 * @param {object[]} messages Messages to group
 * @param {string} strategy Chunking strategy: 'per_message', 'conversation_turns', 'message_batch'
 * @param {number} batchSize Number of messages per batch (for message_batch strategy)
 * @returns {object[]} Grouped message items ready for chunking
 */
function groupMessagesByStrategy(messages, strategy, batchSize = 4) {
    if (!messages.length) return [];

    switch (strategy) {
        case 'conversation_turns': {
            // Group user + AI message pairs
            const grouped = [];
            for (let i = 0; i < messages.length; i += 2) {
                const pair = [messages[i]];
                if (i + 1 < messages.length) {
                    pair.push(messages[i + 1]);
                }
                // Combine texts with speaker labels
                const combinedText = pair.map(m => {
                    const role = m.is_user ? 'User' : 'Character';
                    return `[${role}]: ${m.text}`;
                }).join('\n\n');

                grouped.push({
                    text: combinedText,
                    hash: getStringHash(combinedText),
                    index: messages[i].index,
                    metadata: {
                        strategy: 'conversation_turns',
                        messageIds: pair.map(m => m.index),
                        messageHashes: pair.map(m => m.hash), // Store individual hashes for injection lookup
                        startIndex: messages[i].index,
                        endIndex: pair[pair.length - 1].index
                    }
                });
            }
            return grouped;
        }

        case 'message_batch': {
            // Group N messages together
            const grouped = [];
            for (let i = 0; i < messages.length; i += batchSize) {
                const batch = messages.slice(i, i + batchSize);
                // Combine texts with speaker labels
                const combinedText = batch.map(m => {
                    const role = m.is_user ? 'User' : 'Character';
                    return `[${role}]: ${m.text}`;
                }).join('\n\n');

                grouped.push({
                    text: combinedText,
                    hash: getStringHash(combinedText),
                    index: batch[0].index,
                    metadata: {
                        strategy: 'message_batch',
                        batchSize: batch.length,
                        messageIds: batch.map(m => m.index),
                        messageHashes: batch.map(m => m.hash), // Store individual hashes for injection lookup
                        startIndex: batch[0].index,
                        endIndex: batch[batch.length - 1].index
                    }
                });
            }
            return grouped;
        }

        case 'per_message':
        default:
            // Current behavior - each message is its own item
            return messages.map(m => ({
                text: m.text,
                hash: m.hash,
                index: m.index,
                is_user: m.is_user,
                metadata: {
                    strategy: 'per_message',
                    messageId: m.index,
                    messageHashes: [m.hash] // Consistent with grouped strategies
                }
            }));
    }
}

/**
 * Filters out chunks that have been disabled by scene vectorization
 * @param {object[]} chunks Chunks to filter
 * @returns {object[]} Chunks not disabled by scenes
 */
function filterSceneDisabledChunks(chunks) {
    const filtered = chunks.filter(chunk => {
        const isDisabled = isChunkDisabledByScene(chunk.hash, chunk.collectionId);
        if (isDisabled) {
            logger.debug(`VectHare: Chunk ${chunk.hash} is disabled by scene`);
        }
        return !isDisabled;
    });

    if (filtered.length !== chunks.length) {
        logger.debug(`VectHare: Scene filtering: ${chunks.length} → ${filtered.length} chunks (${chunks.length - filtered.length} disabled by scenes)`);
    }

    return filtered;
}

/**
 * Remove chunks explicitly disabled in the Chunk Visualizer or in backend
 * metadata. Collection enablement controls whether a collection is queried;
 * it must not override the per-entry switches inside that collection.
 */
export function filterManuallyDisabledChunks(chunks) {
    return chunks.filter(chunk => {
        const stored = getChunkMetadata(chunk.hash, chunk.collectionId);
        const effective = { ...chunk.metadata, ...stored };
        return effective.enabled !== false && effective.disabled !== true;
    });
}

/**
 * Promote exact entry-keyword matches to authoritative retrieval hits.
 *
 * Keyword activation is intentionally binary: once an enabled entry's keyword
 * occurs in the query, semantic similarity must not keep that entry below the
 * score threshold. Entry/scene/condition filtering is performed before this
 * helper is called, so a disabled entry is never re-enabled by its keyword.
 */
function chunkKeywordMatches(chunk, textLower, extracted = new Set()) {
    const storedKeywords = getChunkMetadata(chunk.hash, chunk.collectionId)?.keywords;
    const rawKeywords = storedKeywords ?? chunk.metadata?.keywords ?? chunk.keywords ?? [];
    if (!Array.isArray(rawKeywords)) return [];
    return rawKeywords
        .filter(keyword => keyword && keyword.enabled !== false)
        .map(keyword => typeof keyword === 'string' ? keyword : keyword.text)
        .filter(text => typeof text === 'string')
        .map(text => text.trim().normalize('NFKC').toLowerCase())
        .filter(keyword => keyword && (extracted.has(keyword) || queryHasKeyword(textLower, keyword)));
}

/**
 * Entries named in recent story memory outrank plain semantic hits, but stay
 * behind entries named in the current messages.
 */
export function markMemoryKeywordMatches(chunks, memoryText, threshold = 0) {
    const memoryLower = String(memoryText || '').normalize('NFKC').toLowerCase();
    if (!memoryLower) return 0;
    let matchedCount = 0;
    for (const chunk of chunks) {
        if (chunk.keywordForceInjected || chunkKeywordMatches(chunk, memoryLower).length === 0) continue;
        chunk.memoryKeywordMatched = true;
        chunk.score = Math.max(chunk.score ?? 0, threshold);
        matchedCount++;
    }
    return matchedCount;
}

export function promoteKeywordMatches(chunks, queryText, extractedKeywords = []) {
    const queryLower = String(queryText || '').normalize('NFKC').toLowerCase();
    const extracted = new Set(extractedKeywords.map(keyword =>
        (typeof keyword === 'object' ? keyword?.text : keyword)?.toLowerCase(),
    ).filter(Boolean));

    let matchedCount = 0;
    for (const chunk of chunks) {
        const matchedKeywords = chunkKeywordMatches(chunk, queryLower, extracted);

        if (matchedKeywords.length === 0) continue;

        const oldScore = chunk.score ?? 0;
        chunk.keywordMatched = true;
        chunk.keywordForceInjected = true;
        chunk.matchedQueryKeywords = [...new Set(matchedKeywords)];
        chunk.matchedKeywords = chunk.matchedQueryKeywords;
        chunk.keywordBoosted = true;
        chunk.originalScore ??= oldScore;
        chunk.score = 1.0;
        matchedCount++;
    }

    return matchedCount;
}

/**
 * Applies chunk-level conditions to filter results
 * @param {object[]} chunks Chunks with metadata
 * @param {object[]} chat Chat messages for context
 * @param {object} settings VectHare settings
 * @returns {Promise<object[]>} Filtered chunks
 */
async function applyChunkConditions(chunks, chat, settings, trackActivations = true) {
    // First honor explicit per-entry state, then filter chunks disabled by scenes.
    // Previously the visualizer persisted enabled=false correctly, but this
    // retrieval path never read it, so widening Qdrant retrieval activated
    // nearly every entry in a collection.
    let filtered = filterManuallyDisabledChunks(chunks);
    filtered = filterSceneDisabledChunks(filtered);

    // Check if any chunks have conditions (from chunk metadata)
    const chunksWithConditions = filtered.map(chunk => {
        const chunkMeta = getChunkMetadata(chunk.hash, chunk.collectionId);
        if (chunkMeta?.conditions?.enabled) {
            return { ...chunk, conditions: chunkMeta.conditions };
        }
        return chunk;
    });

    // If no chunks have conditions, return filtered
    const hasAnyConditions = chunksWithConditions.some(c => c.conditions?.enabled);
    if (!hasAnyConditions) {
        return filtered;
    }

    // Build search context for condition evaluation
    const context = buildSearchContext(chat, normalizeQueryDepth(settings.query), chunksWithConditions, {
        generationType: settings.generationType || 'normal',
        isGroupChat: settings.isGroupChat || false,
        currentCharacter: settings.currentCharacter || null,
        activeLorebookEntries: settings.activeLorebookEntries || [],
        activationHistory: window.VectHare_ActivationHistory || {}
    });

    // Filter chunks by their conditions
    const conditionFilteredChunks = filterChunksByConditions(chunksWithConditions, context);

    // Track activation for frequency conditions
    if (trackActivations) {
        conditionFilteredChunks.forEach(chunk => {
            if (chunk.conditions?.enabled) trackChunkActivation(chunk.hash, chat.length);
        });
    }

    logger.debug(`VectHare: Chunk conditions filtered ${filtered.length} → ${conditionFilteredChunks.length}`);
    return conditionFilteredChunks;
}

/**
 * Tracks chunk activation for frequency/cooldown conditions
 * @param {number} hash Chunk hash
 * @param {number} messageCount Current message count
 */
function trackChunkActivation(hash, messageCount) {
    if (!window.VectHare_ActivationHistory) {
        window.VectHare_ActivationHistory = {};
    }

    const history = window.VectHare_ActivationHistory[hash] || { count: 0, lastActivation: null };
    window.VectHare_ActivationHistory[hash] = {
        count: history.count + 1,
        lastActivation: messageCount
    };
}

/**
 * Rerank chunks using BananaBread's reranking endpoint
 * @param {string} query The search query
 * @param {Array} chunks Array of chunks with text
 * @param {object} settings VectHare settings
 * @returns {Promise<Array>} Chunks with updated scores from reranker
 */
async function rerankWithBananaBread(query, chunks, settings) {
    if (!chunks.length) return chunks;

    const apiUrl = settings.use_alt_endpoint ? settings.alt_endpoint_url : 'http://localhost:8008';
    const documents = chunks.map(c => c.text);

    try {
        const response = await pluginRequest('/rerank', { signal: settings.embedding_signal, body: {
                apiUrl,
                apiKey: settings.bananabread_api_key || '', // Include API key for authentication
                query,
                documents,
                top_k: chunks.length
            } });

        if (!response.ok) {
            console.warn('VectHare: Reranking failed, using original scores');
            return chunks;
        }

        const data = await response.json();
        if (!data.results || !Array.isArray(data.results)) {
            return chunks;
        }

        // Apply rerank scores - results are sorted by score desc
        // Each result has { index, score } where index refers to original position
        const rerankedChunks = data.results.map(r => {
            const chunk = { ...chunks[r.index] };
            chunk.rerankScore = r.score;
            chunk.originalScore = chunk.score;
            chunk.score = r.score; // Replace score with rerank score
            return chunk;
        });

        logger.debug(`VectHare: Reranked ${rerankedChunks.length} chunks with BananaBread`);
        return rerankedChunks;
    } catch (error) {
        console.warn('VectHare: Reranking error:', error.message);
        return chunks;
    }
}

/**
 * Synchronizes chat with the vector index.
 *
 * How it works:
 * 1. Get all messages, get all vectorized hashes from DB
 * 2. Pending = grouped items whose hash is not yet in the DB
 * 3. Insert the first `batchSize` pending items in one call
 * 4. Callers repeat until `remaining` is 0
 *
 * @param {object} settings VectHare settings
 * @param {number} batchSize Number of messages to process per call
 * @param {boolean} bypassAutoSync Allow an explicit/manual vectorization to run
 * even when automatic synchronization is disabled
 * @param {boolean} drain Process the entire snapshot in bounded batches
 * @returns {Promise<object>} Progress info
 */
export async function synchronizeChat(settings, batchSize = 5, bypassAutoSync = false, drain = false) {
    const chatId = getCurrentChatId();
    const { chat, chatMetadata } = getContext();
    const stopped = { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    // Build proper collection ID using chat UUID first
    const collectionId = chatSyncTarget(getChatCollectionId());
    if (!collectionId) {
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    // Check per-collection autoSync setting instead of global enabled_chats
    const { isCollectionAutoSyncEnabled } = await import('./collection-metadata.js');
    const chatRecall = settings.chat_recall_enabled === true;
    if (!bypassAutoSync && !chatRecall && !isCollectionAutoSyncEnabled(collectionId)) {
        return { remaining: -1, messagesProcessed: 0, chunksCreated: 0 };
    }

    // Per Scene strategy: don't auto-vectorize on message events
    // Scenes are vectorized when user marks scene end (via createSceneChunk)
    if (settings.chunking_strategy === 'per_scene' && !chatRecall) {
        return { remaining: 0, messagesProcessed: 0, chunksCreated: 0 };
    }

    const current = () => {
        const ctx = getContext();
        return chatId && chatId === getCurrentChatId() && chat === ctx.chat && chatMetadata === ctx.chatMetadata;
    };
    if (!Array.isArray(chat) || !current()) return stopped;
    try {
        await waitUntilCondition(() => !syncController && !is_send_press, 1000);
    } catch {
        return stopped;
    }
    // Two waiters can resume together. Only the owner releases the lock.
    if (syncController || is_send_press || !current()) return stopped;
    const controller = syncController = new AbortController();
    const canContinue = () => current() && !controller.signal.aborted && !is_send_press;
    try {
        // Resolve once, before registration can change how a bare name is routed.
        const options = resolveCollectionSettings(collectionId, { ...settings, embedding_signal: controller.signal });
        // A single snapshot per run. Old backends can serialize hashes as strings.
        const seen = new Set((await getSavedHashes(collectionId, options)).map(String));
        if (!canContinue()) return stopped;
        const locator = options.collection_locator;
        const registryKey = `${locator?.backend || options.vector_backend || 'standard'}:${locator?.source || options.source || 'transformers'}:${parseRegistryKey(collectionId).collectionId}`;
        if (seen.size) tagChatCollection(registryKey);
        const strategy = chatRecall ? 'per_message' : (options.chunking_strategy || 'per_message');
        const messages = [];
        for (let index = 0; index < chat.length; index++) {
            const msg = chat[index];
            if (!canIndexMessage(msg)) continue;
            const raw = getTextWithoutAttachments(msg);
            if (!raw) continue;
            const expanded = String(substituteParams(raw));
            const hash = getStringHash(expanded);
            if (strategy === 'per_message' && seen.has(String(hash))) continue;
            const text = cleanText(expanded);
            if (text.trim()) messages.push({ text, hash, index, is_user: msg.is_user });
        }
        const groupSize = Math.max(1, Math.trunc(options.batch_size) || 4);
        const pending = groupMessagesByStrategy(messages, strategy, groupSize).filter(item => {
            const key = String(item.hash);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        const size = Math.max(1, Math.trunc(batchSize) || 1);
        const level = options.keyword_extraction_level || 'balanced';
        let chunksCreated = 0;
        let itemsFailed = 0;
        let messagesProcessed = 0;
        const insert = async items => {
            await insertVectorItems(collectionId, prepareItemsForInsertion(items), options, (embedded, total) => {
                if (bypassAutoSync && canContinue()) progressTracker.updateEmbeddingProgress(embedded, total);
            });
            chunksCreated += items.length;
        };
        const recordFirstWrite = () => {
            if (current()) {
                registerCollection(registryKey);
                tagChatCollection(registryKey);
            }
        };
        for (let start = 0; start < pending.length; start += size) {
            if (!canContinue()) return stopped;
            const batch = pending.slice(start, start + size);
            for (const item of batch) {
                item.keywords = level === 'off' ? [] : extractBM25Keywords(item.text, { level, settings: options });
            }
            const previous = chunksCreated;
            try {
                await insert(batch);
            } catch (error) {
                if (!canContinue()) return stopped;
                if (batch.length === 1) throw error;
                // A transport error may have happened after a partial write.
                // Reconcile once before isolating a bad item in the batch.
                const saved = new Set((await getSavedHashes(collectionId, options)).map(String));
                for (const item of batch) {
                    if (!canContinue()) return stopped;
                    if (saved.has(String(item.hash))) {
                        chunksCreated++;
                        continue;
                    }
                    try {
                        await insert([item]);
                    } catch (cause) {
                        if (!canContinue()) return stopped;
                        itemsFailed++;
                        console.warn('VectHare: Could not index message', item.index, cause.message);
                    }
                }
                if (previous === chunksCreated) throw error;
            }
            if (previous === 0 && chunksCreated) recordFirstWrite();
            messagesProcessed += batch.length;
            if (!canContinue()) return stopped;
            if (bypassAutoSync) {
                progressTracker.updateProgress(messagesProcessed, 'Vectorizing chat');
                progressTracker.updateChunks(chunksCreated);
            }
            if (!drain) break;
        }
        return { remaining: pending.length - messagesProcessed, messagesProcessed, chunksCreated, itemsFailed };
    } catch (error) {
        if (!current() || controller.signal.aborted) return stopped;
        throw error;
    } finally {
        syncController = null;
    }
}

function canIndexMessage(msg) {
    return !!msg?.mes && !msg.is_hidden && !msg.extra?.tool_invocations
        && (!msg.is_system || msg.extra?.sc_ghosted === true);
}

// ============================================================================
// REARRANGE CHAT PIPELINE - Helper Functions
// ============================================================================
// These functions break down the rearrangeChat logic into discrete stages
// for better maintainability and testability.
// ============================================================================

/**
 * Stage 1: Gather all collections that should be queried
 * @param {object} settings VectHare settings
 * @returns {string[]} Array of collection IDs to query
 */
function gatherCollectionsToQuery(settings) {
    const chatCollectionId = chatSyncTarget(getChatCollectionId());
    const currentChatId = getCurrentChatId();
    const chatPolicy = getChatCollectionPolicy(currentChatId);
    const collectionsToQuery = new Set();
    const qualified = new Set();
    const include = id => {
        const { backend, collectionId } = parseRegistryKey(id);
        if (backend) qualified.add(collectionId);
        collectionsToQuery.add(id);
    };

    // A chat with multiple physical copies may not have a selected
    // destination yet. Its ambiguity must not suppress independent lore.
    const bareChatId = parseRegistryKey(chatCollectionId).collectionId;
    if (chatCollectionId && chatSearchEnabled(chatCollectionId)) include(chatCollectionId);

    // Get all other registered collections that are enabled
    const registry = getCollectionRegistry();
    for (const registryKey of registry) {
        // Use proper registry key parser to extract collection ID
        const parsedKey = parseRegistryKey(registryKey);
        const collectionId = parsedKey.collectionId;

        // Skip if this is the current chat collection (already handled above)
        if (collectionId === bareChatId) {
            continue;
        }

        // Check if collection is enabled. getCollectionMeta/isCollectionEnabled resolve
        // metadata across bare-id/registry-key/legacy forms internally, so the bare
        // collectionId works for both the enabled check and the actual query.
        if (isCollectionEnabled(registryKey)) {
            include(registryKey);
        }
    }

    // Add explicitly selected/forced collections for this chat. These bypass
    // trigger/condition activation later, but still respect disabled state here.
    for (const selectedId of chatPolicy.selectedCollections || []) {
        if (!collectionsToQuery.has(selectedId) && isCollectionEnabled(selectedId)) include(selectedId);
    }

    // Prefer qualified names over bare aliases without collapsing different
    // stores that happen to have the same physical collection name.
    const deduplicated = [...collectionsToQuery].filter(id => {
        const parsed = parseRegistryKey(id);
        return parsed.backend || !qualified.has(parsed.collectionId);
    });
    return withChatRecallCollection(applyChatCollectionPolicy(deduplicated, currentChatId), settings);
}

function chatSearchEnabled(id) {
    try {
        return isCollectionEnabled(id);
    } catch (error) {
        logger.debug('VectHare: Could not resolve the current chat collection', error.message);
        return false;
    }
}

/** Adds the current chat's collection when chat recall is on. */
function withChatRecallCollection(collectionIds, settings) {
    const chatCollectionId = settings.chat_recall_enabled === true ? chatSyncTarget(getChatCollectionId()) : null;
    const bare = parseRegistryKey(chatCollectionId).collectionId;
    if (!chatCollectionId || !chatSearchEnabled(chatCollectionId)
        || collectionIds.some(id => parseRegistryKey(id).collectionId === bare)) {
        return collectionIds;
    }
    return [...collectionIds, chatCollectionId];
}

function isCurrentChatCollection(collectionId) {
    const chatCollectionId = chatSyncTarget(getChatCollectionId());
    return !!chatCollectionId && parseRegistryKey(collectionId).collectionId === parseRegistryKey(chatCollectionId).collectionId;
}

/** Hits recall handles: this chat's own messages. Other chats' hits stay ordinary results. */
function isRecallChunk(chunk) {
    return isCurrentChatCollection(chunk.collectionId);
}

function isChatChunk(chunk) {
    return parseCollectionId(parseRegistryKey(chunk.collectionId).collectionId).type === 'chat';
}

/**
 * Stage 2: Build the searches. A long joined query averages away what the
 * current turn is about, so the user's message and the end of the latest reply
 * are searched separately.
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings
 * @returns {string[]} Distinct non-empty query texts
 */
export function buildSearchQueries(chat, settings, memoryText = '') {
    const visible = chat.filter(x => !x.is_system && canIndexMessage(x));
    const latestUser = visible.findLast(x => x.is_user);
    const latestReply = visible.findLast(x => !x.is_user);
    const tailChars = Math.max(0, Math.trunc(settings.query_tail_chars ?? 600));
    const queries = [
        latestUser ? substituteParams(latestUser.mes).trim() : '',
        latestReply && tailChars > 0 ? substituteParams(latestReply.mes).slice(-tailChars).trim() : '',
        memoryText,
    ];
    return [...new Set(queries.filter(Boolean))];
}

// Summaryception 6 puts the current scene first. Its pinned notes and
// quoted history are not search terms and need not leave the prompt.
function summaryContext() {
    const memory = String(extension_prompts?.summaryception?.value || '').trim();
    if (!memory.startsWith('[Roleplay memory.')) return { story: memory, legacy: true, history: '' };
    const [current, history = ''] = memory.split('\nEarlier evidence, oldest first. Past conditions may have changed.\n', 2);
    const heading = /^Story(?: through #\d+)?\n(?=## )/m.exec(current);
    return { story: heading ? current.slice(heading.index + heading[0].length).trim() : '', legacy: false, history };
}

export function readSummaryMemory(settings) {
    const limit = Math.max(0, Math.trunc(settings.summary_context_chars ?? 1500));
    if (!limit) return '';
    const { story, legacy } = summaryContext();
    if (story.length <= limit) return story;
    if (!legacy) return story.slice(0, limit).trim();
    // Older chronological summaries put recent events last.
    const tail = story.slice(-limit);
    const lineStart = tail.indexOf('\n');
    return (lineStart >= 0 ? tail.slice(lineStart + 1) : tail).trim();
}

export function readSummaryKeywordText(settings) {
    if (Math.trunc(settings.summary_context_chars ?? 1500) <= 0) return '';
    return summaryContext().story;
}

function quotedOriginals() {
    const quoted = new Map();
    for (const match of summaryContext().history.matchAll(/^Original #(\d+) · (".*")$/gm)) {
        try {
            const quote = JSON.parse(match[2]);
            if (typeof quote === 'string') quoted.set(Number(match[1]), quote.replaceAll('{\u200b{', '{{'));
        } catch { /* Incomplete quote. Keep the original eligible. */ }
    }
    return quoted;
}

/** Text that exact entry keywords are matched against. */
export function buildKeywordScanText(chat, settings) {
    const depth = Math.max(0, Math.trunc(settings.keyword_scan_messages ?? 20));
    if (depth === 0) return '';
    return chat.filter(x => !x.is_system && canIndexMessage(x)).slice(-depth).map(x => substituteParams(x.mes)).join('\n');
}

/** Keeps each chunk's best-scoring hit per collection across several searches. */
function mergeBestQueryResults(resultMaps, collectionIds) {
    const merged = {};
    for (const collectionId of collectionIds) {
        const best = new Map();
        let error;
        for (const result of resultMaps.map(map => map[collectionId]).filter(Boolean)) {
            error ??= result.error;
            result.hashes.forEach((hash, idx) => {
                const meta = result.metadata[idx];
                const rank = meta.score ?? meta.bm25Score ?? 0;
                if (!best.has(String(hash)) || rank > best.get(String(hash)).rank) best.set(String(hash), { hash, meta, rank });
            });
        }
        const rows = [...best.values()].sort((a, b) => b.rank - a.rank);
        merged[collectionId] = { hashes: rows.map(r => r.hash), metadata: rows.map(r => r.meta), ...(rows.length ? {} : { error }) };
    }
    return merged;
}

/**
 * Stage 3: Query all active collections and merge results
 * @param {string[]} activeCollections Collections that passed activation filters
 * @param {string|string[]} queryText One search, or several whose hits are merged
 * @param {object} settings VectHare settings
 * @param {object[]} chat Current chat messages
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Array of chunk objects with scores
 */
export async function queryAndMergeCollections(activeCollections, queryText, settings, chat, debugData) {
    const activeSet = new Set(activeCollections);
    activeCollections = [...activeSet];
    const totalStart = performance.now();
    let chunksForVisualizer = [];
    const collectionResultLists = [];
    // Fetch the candidate budget from each backend. `top_k`/`final_k` is the
    // final injection limit and using it here caused Qdrant to return only that
    // tiny prefix before conditions, thresholds, and fusion could run.
    const { candidateK, candidateKMax } = resolveRetrievalBudgets(settings);

    // Most backends include text. Only scan the prompt for legacy rows.
    let chatHashMap;
    const lookupMessage = hash => {
        if (!chatHashMap) {
            chatHashMap = new Map();
            for (const msg of chat) {
                if (!canIndexMessage(msg)) continue;
                const key = String(getStringHash(substituteParams(getTextWithoutAttachments(msg))));
                if (!chatHashMap.has(key)) chatHashMap.set(key, msg);
            }
        }
        return chatHashMap.get(String(hash));
    };

    const backendStart = performance.now();
    // A query is a string searched in every collection, or { text, collections }
    // searched only in the listed ones.
    const queries = (Array.isArray(queryText) ? queryText : [queryText])
        .map(query => typeof query === 'string' ? { text: query, collections: activeCollections } : query)
        .map(query => ({ ...query, collections: query.collections.filter(id => activeSet.has(id)) }))
        .filter(query => query.collections.length > 0);
    // Threshold locally after keyword promotion. Applying it in the backend
    // would discard low-vector-score keyword hits before they can be promoted
    // to an authoritative 100% match.
    const outcomes = await Promise.allSettled(queries.map(query => queryMultipleCollections(
        query.collections, query.text, candidateK, 0, settings,
    )));
    settings.embedding_signal?.throwIfAborted();
    const resultMaps = outcomes.filter(outcome => outcome.status === 'fulfilled').map(outcome => outcome.value);
    let resultMap;
    if (resultMaps.length === 0) {
        // A request-wide failure is reported for every collection; per-collection
        // failures are represented by the backend as empty results with `error`.
        const message = outcomes[0]?.reason?.message;
        resultMap = Object.fromEntries(activeCollections.map(id => [id, { hashes: [], metadata: [], error: message }]));
    } else {
        resultMap = resultMaps.length === 1 ? resultMaps[0] : mergeBestQueryResults(resultMaps, activeCollections);
    }
    const queryEmbeddingMs = resultMaps.reduce((sum, map) => sum + (map._timings?.queryEmbeddingMs || 0), 0);
    const reportedBackendMs = resultMaps.length ? resultMaps.reduce((sum, map) => sum + (map._timings?.backendSearchMs || 0), 0) : null;
    const backendSearchMs = performance.now() - backendStart;
    const normalizationStart = performance.now();

    for (const collectionId of activeCollections) {
        try {
            const queryResults = resultMap[collectionId] || { hashes: [], metadata: [] };
            if (queryResults.error) {
                throw new Error(queryResults.error);
            }

            // TRACE: Vector query results for this collection
            addTrace(debugData, 'vector_search', `Query completed for ${collectionId}`, {
                collectionId,
                hashesReturned: queryResults.hashes.length,
                hashes: queryResults.hashes.slice(0, 5),
                scoreBreakdown: queryResults.metadata.slice(0, 5).map(m => ({
                    finalScore: m.score?.toFixed(3),
                    originalScore: m.originalScore?.toFixed(3),
                    keywordBoost: m.keywordBoost?.toFixed(2) || '1.00',
                    matchedKeywords: m.matchedKeywords || [],
                    keywordBoosted: m.keywordBoosted || false
                }))
            });

            logger.debug(`VectHare: Retrieved ${queryResults.hashes.length} chunks from ${collectionId}`);

            // Build chunks with text for visualizer
            const collectionChunks = queryResults.metadata.map((meta, idx) => {
                const hash = queryResults.hashes[idx];
                const normalizedMetadata = { ...meta, collectionId };

                // Prefer text from metadata (stored in vector DB)
                let text = meta.text;
                let textSource = 'metadata';

                // Fallback: try to find in chat messages if not in metadata
                if (!text) {
                    const chatMessage = lookupMessage(hash);
                    text = chatMessage ? substituteParams(getTextWithoutAttachments(chatMessage)) : '(text not found)';
                    textSource = chatMessage ? 'chat_lookup' : 'not_found';

                    // Debug: Log when text is not found
                    if (textSource === 'not_found') {
                        console.warn(`[VectHare] ⚠️ Chunk text not found! hash=${hash}, meta.text=${meta.text ? 'exists' : 'missing'}, chatMessage=${chatMessage ? 'found' : 'not found'}`);
                    }
                }

                // TRACE: Record initial chunk state
                recordChunkFate(debugData, hash, 'vector_search', 'passed', null, {
                    finalScore: meta.score ?? 1.0,
                    originalScore: meta.originalScore,
                    keywordBoost: meta.keywordBoost,
                    matchedKeywords: meta.matchedKeywords,
                    textSource,
                    textLength: text?.length || 0,
                    collectionId
                });

                return {
                    hash: hash,
                    metadata: normalizedMetadata,
                    score: meta.score ?? 1.0,
                    originalScore: meta.originalScore,
                    keywordBoost: meta.keywordBoost,
                    matchedKeywords: meta.matchedKeywords,
                    matchedKeywordsWithWeights: meta.matchedKeywordsWithWeights,
                    keywordBoosted: meta.keywordBoosted,
                    similarity: meta.score ?? 1.0,
                    text: text,
                    index: meta.messageId || meta.index || 0,
                    collectionId: collectionId,
                    decayApplied: false,
                    // Hybrid search scores
                    vectorScore: meta.vectorScore,
                    textScore: meta.textScore,
                    hybridSearch: meta.hybridSearch
                };
            });

            // Collection metadata is optional. Retrieval must still succeed while
            // settings are loading, or when an older installation has no entry.
            let collectionMeta = {};
            try {
                collectionMeta = getCollectionMeta(collectionId) || {};
            } catch (error) {
                logger.debug(`VectHare: Collection metadata unavailable for ${collectionId}`, {
                    error: error.message,
                });
            }
            collectionResultLists.push({
                collectionId,
                results: collectionChunks,
                weight: collectionMeta.fusionWeight ?? 1,
                sourcePriority: collectionMeta.sourcePriority,
                collectionSize: collectionMeta.collectionSize ?? queryResults.collectionSize ?? null,
                collectionType: collectionMeta.collectionType && collectionMeta.collectionType !== 'unknown'
                    ? collectionMeta.collectionType
                    : (collectionMeta.scope || 'unknown'),
                embedding: collectionMeta.embedding,
            });
        } catch (error) {
            console.warn(`VectHare: Failed to query collection ${collectionId}:`, error.message);
            addTrace(debugData, 'vector_search', `Query failed for ${collectionId}`, {
                collectionId,
                error: error.message
            });
        }
    }

    // Never compare raw scores across collections. Each backend list is already
    // ranked, so weighted RRF provides stable fusion without per-query min/max.
    const fusion = fuseCollectionResults(collectionResultLists, {
        rrfK: settings.collection_rrf_k,
        sourcePriorities: settings.collection_source_priorities,
    });
    // Keyword activation cannot be authoritative if the matching entry is
    // discarded in a small semantic prefix. Retain the complete configured
    // candidate window so even a low-ranked keyword hit can be promoted.
    chunksForVisualizer = fusion.results.slice(0, candidateKMax);
    addTrace(debugData, 'collection_fusion', 'Merged ranked collection lists', {
        method: fusion.method,
        heterogeneous: fusion.heterogeneous,
        embeddingSpaces: fusion.embeddingSpaces,
        hasUnknownEmbeddingSpace: fusion.hasUnknownEmbeddingSpace,
    });

    const normalizationMs = performance.now() - normalizationStart;
    const timings = {
        queryEmbeddingMs,
        backendSearchMs: reportedBackendMs || backendSearchMs,
        resultNormalizationMs: normalizationMs,
        totalRetrievalMs: performance.now() - totalStart,
    };
    logger.debug('[VectHare] Retrieval timings', timings);
    addTrace(debugData, 'performance', 'Retrieval timings', timings);

    return chunksForVisualizer;
}

/**
 * Stage 3.5: Expand summary chunks to their parent chunks (dual-vector system)
 * When a summary chunk matches a query, we want to inject the full parent text instead.
 * The summary's score is preserved since that's what semantically matched.
 *
 * @param {object[]} chunks Chunks from query results
 * @param {string[]} activeCollections Collections that were queried
 * @param {object} settings VectHare settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Chunks with summaries expanded to parents
 */
async function expandSummaryChunks(chunks, activeCollections, settings, debugData) {
    const expandedChunks = [];
    const parentHashesNeeded = new Map(); // parentHash -> { summaryChunk, collectionId }

    // First pass: identify which chunks are summaries and need parent expansion
    for (const chunk of chunks) {
        const meta = chunk.metadata || {};
        const isSummary = meta.isSummaryChunk || meta.isSummary || meta.isSummaryVector;
        const parentHash = meta.parentHash;

        if (isSummary && parentHash) {
            // Track this summary for parent lookup
            parentHashesNeeded.set(String(parentHash), {
                summaryChunk: chunk,
                collectionId: chunk.collectionId
            });

            addTrace(debugData, 'summary_expansion', `Summary chunk found, will expand to parent`, {
                summaryHash: chunk.hash,
                parentHash: parentHash,
                summaryScore: chunk.score?.toFixed(3),
                collectionId: chunk.collectionId
            });
        } else {
            // Not a summary, keep as-is
            expandedChunks.push(chunk);
        }
    }

    // If no summaries found, return original chunks
    if (parentHashesNeeded.size === 0) {
        return chunks;
    }

    // Second pass: fetch parent chunks from the vector DB
    // Group by collection for efficiency
    const parentsByCollection = new Map();
    for (const [parentHash, info] of parentHashesNeeded) {
        const collectionId = info.collectionId;
        if (!parentsByCollection.has(collectionId)) {
            parentsByCollection.set(collectionId, []);
        }
        parentsByCollection.get(collectionId).push({ parentHash, summaryChunk: info.summaryChunk });
    }

    // Fetch parents from each collection
    for (const [collectionId, parentInfos] of parentsByCollection) {
        try {
            // Get all chunks from this collection with metadata
            const collectionData = await getSavedHashes(collectionId, settings, true);

            if (collectionData && collectionData.metadata) {
                // Build a lookup map of hash -> chunk data
                const chunkLookup = new Map();
                for (let i = 0; i < collectionData.hashes.length; i++) {
                    const hash = String(collectionData.hashes[i]);
                    chunkLookup.set(hash, collectionData.metadata[i]);
                }

                // Find each parent and create expanded chunk
                for (const { parentHash, summaryChunk } of parentInfos) {
                    const parentData = chunkLookup.get(String(parentHash));

                    if (parentData) {
                        // Found parent - create expanded chunk with parent's text but summary's score
                        const expandedChunk = {
                            ...summaryChunk,
                            hash: parentHash, // Use parent's hash for deduplication
                            text: parentData.text || parentData.mes || '(parent text not found)',
                            metadata: {
                                ...parentData,
                                expandedFromSummary: true,
                                originalSummaryHash: summaryChunk.hash,
                                originalSummaryScore: summaryChunk.score
                            },
                            // Keep summary's score since that's what matched the query
                            score: summaryChunk.score,
                            originalScore: summaryChunk.originalScore,
                            expandedFromSummary: true
                        };

                        expandedChunks.push(expandedChunk);

                        recordChunkFate(debugData, parentHash, 'summary_expansion', 'passed',
                            `Expanded from summary #${summaryChunk.hash}`, {
                                summaryHash: summaryChunk.hash,
                                parentTextLength: expandedChunk.text?.length || 0,
                                inheritedScore: summaryChunk.score?.toFixed(3)
                            });

                        addTrace(debugData, 'summary_expansion', `Parent chunk retrieved`, {
                            parentHash: parentHash,
                            summaryHash: summaryChunk.hash,
                            parentTextLength: expandedChunk.text?.length || 0
                        });
                    } else {
                        // Parent not found - keep the summary chunk as fallback
                        console.warn(`VectHare: Parent chunk ${parentHash} not found for summary ${summaryChunk.hash}, using summary text`);
                        expandedChunks.push(summaryChunk);

                        recordChunkFate(debugData, summaryChunk.hash, 'summary_expansion', 'passed',
                            `Parent not found, using summary text`, {
                                parentHash: parentHash,
                                fallback: true
                            });
                    }
                }
            } else {
                // Couldn't get collection data - keep summaries as-is
                for (const { summaryChunk } of parentInfos) {
                    expandedChunks.push(summaryChunk);
                }
            }
        } catch (error) {
            console.warn(`VectHare: Failed to expand summaries from ${collectionId}:`, error.message);
            // Keep summaries as-is on error
            for (const { summaryChunk } of parentInfos) {
                expandedChunks.push(summaryChunk);
            }
        }
    }

    addTrace(debugData, 'summary_expansion', 'Summary expansion complete', {
        originalCount: chunks.length,
        summariesExpanded: parentHashesNeeded.size,
        finalCount: expandedChunks.length
    });

    return expandedChunks;
}

/**
 * Stage 4: Apply threshold filter to chunks
 * @param {object[]} chunks Chunks to filter
 * @param {number} threshold Score threshold
 * @param {object} debugData Debug tracking object
 * @returns {object[]} Filtered chunks
 */
function applyThresholdFilter(chunks, threshold, debugData) {
    const beforeCount = chunks.length;
    const filtered = chunks.filter(chunk => {
        const passes = chunk.score >= threshold;
        if (!passes) {
            recordChunkFate(debugData, chunk.hash, 'threshold', 'dropped',
                `Score ${chunk.score.toFixed(3)} < threshold ${threshold}`,
                { score: chunk.score, threshold }
            );
        } else {
            recordChunkFate(debugData, chunk.hash, 'threshold', 'passed', null,
                { score: chunk.score, threshold }
            );
        }
        return passes;
    });

    addTrace(debugData, 'threshold', 'Threshold filter applied', {
        threshold,
        before: beforeCount,
        after: filtered.length,
        dropped: beforeCount - filtered.length
    });

    return filtered;
}

/**
 * Stage 5: Apply temporal decay to chunks
 * @param {object[]} chunks Chunks to process
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings
 * @param {number} threshold Score threshold for re-filtering
 * @param {object} debugData Debug tracking object
 * @returns {object[]} Chunks with decay applied
 */
function applyTemporalDecayStage(chunks, chat, settings, threshold, debugData) {
    if (!settings.temporal_decay || !settings.temporal_decay.enabled) {
        addTrace(debugData, 'decay', 'Temporal decay skipped (disabled)', { enabled: false });
        chunks.forEach(chunk => {
            recordChunkFate(debugData, chunk.hash, 'decay', 'passed', 'Decay disabled', {
                score: chunk.score
            });
        });
        return chunks;
    }

    const beforeCount = chunks.length;
    addTrace(debugData, 'decay', 'Starting temporal decay', {
        enabled: true,
        sceneAware: settings.temporal_decay.sceneAware,
        halfLife: settings.temporal_decay.halfLife || settings.temporal_decay.half_life,
        strength: settings.temporal_decay.strength || settings.temporal_decay.rate
    });

    const currentMessageId = chat.length - 1;
    const chunksWithScores = chunks.map(chunk => ({
        hash: chunk.hash,
        metadata: chunk.metadata,
        score: chunk.score
    }));

    let decayedChunks;
    let decayType = 'standard';

    // Use scene-aware decay if enabled and scenes exist
    if (settings.temporal_decay.sceneAware) {
        const sceneChunks = chunks.filter(c => c.metadata?.isScene === true);
        const scenes = sceneChunks.map(c => ({
            start: c.metadata.sceneStart,
            end: c.metadata.sceneEnd,
            hash: c.hash,
        }));

        if (scenes.length > 0) {
            decayedChunks = applySceneAwareDecay(chunksWithScores, currentMessageId, scenes, settings.temporal_decay);
            decayType = 'scene_aware';
            logger.debug('VectHare: Applied scene-aware temporal decay to search results');
        } else {
            decayedChunks = applyDecayToResults(chunksWithScores, currentMessageId, settings.temporal_decay);
            decayType = 'standard_no_scenes';
            logger.debug('VectHare: Applied temporal decay to search results (no scenes marked)');
        }
    } else {
        decayedChunks = applyDecayToResults(chunksWithScores, currentMessageId, settings.temporal_decay);
        logger.debug('VectHare: Applied temporal decay to search results');
    }

    decayedChunks.sort((a, b) => b.score - a.score);

    // PERF: Build Map for O(1) lookups instead of O(n) find() per chunk
    const decayedChunksMap = new Map(decayedChunks.map(dc => [dc.hash, dc]));

    // Map decay results back to chunks and record fate
    let result = chunks.map(chunk => {
        // A direct keyword hit is authoritative and remains a perfect match.
        // Temporal weighting must not undo the guarantee before injection.
        if (chunk.keywordForceInjected) {
            recordChunkFate(debugData, chunk.hash, 'decay', 'passed', 'Keyword match bypasses temporal decay', {
                score: 1.0,
            });
            return { ...chunk, score: 1.0, decayApplied: false };
        }

        const decayedChunk = decayedChunksMap.get(chunk.hash);
        if (decayedChunk && (decayedChunk.decayApplied || decayedChunk.sceneAwareDecay)) {
            const decayMultiplier = decayedChunk.score / (decayedChunk.originalScore || 1);
            const newScore = decayedChunk.score;
            const stillAboveThreshold = newScore >= threshold;

            if (stillAboveThreshold) {
                recordChunkFate(debugData, chunk.hash, 'decay', 'passed', null, {
                    originalScore: decayedChunk.originalScore,
                    decayedScore: newScore,
                    decayMultiplier,
                    messageAge: decayedChunk.messageAge || decayedChunk.effectiveAge,
                    decayType
                });
            } else {
                recordChunkFate(debugData, chunk.hash, 'decay', 'dropped',
                    `Decayed score ${newScore.toFixed(3)} < threshold ${threshold}`,
                    {
                        originalScore: decayedChunk.originalScore,
                        decayedScore: newScore,
                        decayMultiplier,
                        messageAge: decayedChunk.messageAge || decayedChunk.effectiveAge,
                        decayType
                    }
                );
            }

            return {
                ...chunk,
                score: newScore,
                originalScore: decayedChunk.originalScore,
                messageAge: decayedChunk.messageAge || decayedChunk.effectiveAge,
                decayApplied: true,
                sceneAwareDecay: decayedChunk.sceneAwareDecay || false,
                decayMultiplier
            };
        }

        recordChunkFate(debugData, chunk.hash, 'decay', 'passed', 'No decay applied', {
            score: chunk.score
        });
        return chunk;
    });

    // Re-filter by threshold after decay
    result = result.filter(c => c.score >= threshold);

    addTrace(debugData, 'decay', 'Temporal decay completed', {
        decayType,
        before: beforeCount,
        after: result.length,
        dropped: beforeCount - result.length
    });

    return result;
}

/**
 * Stage 6: Apply chunk-level conditions
 * @param {object[]} chunks Chunks to filter
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Chunks that passed conditions
 */
async function applyConditionsStage(chunks, chat, settings, debugData, trackActivations = true) {
    const beforeCount = chunks.length;
    // PERF: Build a Map of hash -> chunk data for tracking instead of copying entire array
    const chunkDataByHash = new Map(chunks.map(c => [c.hash, { score: c.score, conditions: c.metadata?.conditions }]));

    addTrace(debugData, 'conditions', 'Starting condition filtering', {
        chunksToFilter: beforeCount,
        hasConditions: chunks.some(c => c.metadata?.conditions)
    });

    const filtered = await applyChunkConditions(chunks, chat, settings, trackActivations);

    // Record which chunks were dropped by conditions
    const afterConditionsHashes = new Set(filtered.map(c => c.hash));
    for (const [hash, data] of chunkDataByHash) {
        if (afterConditionsHashes.has(hash)) {
            recordChunkFate(debugData, hash, 'conditions', 'passed', null, {
                score: data.score,
                hadConditions: !!data.conditions
            });
        } else {
            recordChunkFate(debugData, hash, 'conditions', 'dropped',
                data.conditions
                    ? `Failed condition: ${JSON.stringify(data.conditions)}`
                    : 'Filtered by condition system',
                {
                    score: data.score,
                    conditions: data.conditions
                }
            );
        }
    }

    addTrace(debugData, 'conditions', 'Condition filtering completed', {
        before: beforeCount,
        after: filtered.length,
        dropped: beforeCount - filtered.length
    });

    return filtered;
}

/**
 * Stage 6.5: Process chunk groups and links
 * - Applies exclusive group filtering (only highest-scoring member passes)
 * - Expands inclusive groups into virtual links
 * - Processes chunk links (both explicit and group-generated)
 * @param {object[]} chunks Chunks to process
 * @param {string[]} activeCollections Active collection IDs
 * @param {object} settings VectHare settings
 * @param {object} debugData Debug tracking object
 * @returns {Promise<object[]>} Processed chunks with links applied
 */
async function applyGroupsAndLinksStage(chunks, activeCollections, settings, debugData) {
    const beforeCount = chunks.length;
    let processedChunks = [...chunks];

    addTrace(debugData, 'groups', 'Starting groups and links processing', {
        chunksCount: beforeCount,
        collectionsToCheck: activeCollections.length
    });

    // Collect groups from all active collections
    // PERF: Count modes during collection instead of separate filter passes
    const allGroups = [];
    let inclusiveCount = 0;
    let exclusiveCount = 0;
    for (const collectionId of activeCollections) {
        const meta = getCollectionMeta(collectionId);
        if (meta.groups && meta.groups.length > 0) {
            for (const group of meta.groups) {
                allGroups.push(group);
                if (group.mode === 'inclusive') inclusiveCount++;
                else if (group.mode === 'exclusive') exclusiveCount++;
            }
        }
    }

    if (allGroups.length === 0) {
        addTrace(debugData, 'groups', 'No groups defined in active collections', {});
        // Still process explicit chunk links even without groups
    } else {
        addTrace(debugData, 'groups', `Found ${allGroups.length} groups across collections`, {
            inclusive: inclusiveCount,
            exclusive: exclusiveCount
        });

        // Build a map of all chunks for mandatory group lookup
        const allChunksMap = new Map(chunks.map(c => [String(c.hash), c]));

        // Process groups
        const groupResult = processChunkGroups(chunks, allGroups, allChunksMap, {
            softBoost: settings.group_soft_boost || 0.15
        });

        processedChunks = groupResult.chunks;

        // Log group processing results
        if (groupResult.debug.excluded.length > 0) {
            addTrace(debugData, 'groups', `Exclusive groups filtered ${groupResult.debug.excluded.length} chunks`, {
                excluded: groupResult.debug.excluded.map(e => ({
                    hash: String(e.hash).substring(0, 8),
                    group: e.groupName,
                    beatBy: String(e.beatBy).substring(0, 8)
                }))
            });

            // Record fates for excluded chunks
            for (const ex of groupResult.debug.excluded) {
                const loser = allChunksMap.get(String(ex.hash));
                if (loser) debugData.exclusions.push({
                    collectionId: loser.collectionId, hash: ex.hash, reason: 'group',
                    detail: `${ex.groupName} selected #${ex.beatBy}`,
                });
                recordChunkFate(debugData, ex.hash, 'groups', 'dropped',
                    `Excluded by group "${ex.groupName}" - beaten by chunk #${String(ex.beatBy).substring(0, 8)}`,
                    { score: ex.score, winnerScore: ex.winnerScore }
                );
            }
        }

        if (groupResult.debug.forced.length > 0) {
            addTrace(debugData, 'groups', `Mandatory groups force-included ${groupResult.debug.forced.length} chunks`, {
                forced: groupResult.debug.forced.map(f => ({
                    hash: String(f.hash).substring(0, 8),
                    group: f.groupName
                }))
            });

            // Record fates for forced chunks
            for (const f of groupResult.debug.forced) {
                recordChunkFate(debugData, f.hash, 'groups', 'passed',
                    `Force-included by mandatory group "${f.groupName}"`,
                    { reason: f.reason }
                );
            }
        }

        // PERF: Build chunk metadata map ONCE and reuse for both virtual and explicit links
        const chunkMetadataMap = new Map();
        for (const chunk of processedChunks) {
            const meta = getChunkMetadata(chunk.hash, chunk.collectionId) || {};
            chunkMetadataMap.set(String(chunk.hash), meta);
        }

        // If there are virtual links from inclusive groups, merge them with chunk metadata
        if (groupResult.virtualLinks && groupResult.virtualLinks.size > 0) {
            addTrace(debugData, 'groups', `Inclusive groups generated ${groupResult.debug.virtualLinksCreated} virtual links`, {});

            // Merge virtual links into metadata
            const mergedMetadata = mergeVirtualLinks(chunkMetadataMap, groupResult.virtualLinks);

            // Process links (both explicit and group-generated)
            const linkResult = processChunkLinks(processedChunks, mergedMetadata, settings.group_soft_boost || 0.15);
            processedChunks = linkResult.chunks;

            // Handle hard-linked chunks that need to be fetched
            // Note: Fetching missing hard-linked chunks would require additional backend calls
            // and complex deduplication logic. Currently, hard links only boost already-matched chunks.
            if (linkResult.missingHardLinks && linkResult.missingHardLinks.length > 0) {
                addTrace(debugData, 'groups', `Hard links require ${linkResult.missingHardLinks.length} additional chunks (not fetched)`, {
                    hashes: linkResult.missingHardLinks.map(h => String(h).substring(0, 8))
                });
            }

            // Log soft link boosts
            const boostedChunks = processedChunks.filter(c => c.softLinked);
            if (boostedChunks.length > 0) {
                addTrace(debugData, 'groups', `Soft links boosted ${boostedChunks.length} chunks`, {
                    boosted: boostedChunks.map(c => ({
                        hash: String(c.hash).substring(0, 8),
                        boost: c.linkBoost
                    }))
                });
            }
        } else {
            // No virtual links - process explicit chunk links only
            // Filter to only chunks with explicit links
            const chunksWithLinks = new Map();
            for (const [hash, meta] of chunkMetadataMap) {
                if (meta.links && meta.links.length > 0) {
                    chunksWithLinks.set(hash, meta);
                }
            }

            if (chunksWithLinks.size > 0) {
                const linkResult = processChunkLinks(processedChunks, chunksWithLinks, settings.group_soft_boost || 0.15);
                processedChunks = linkResult.chunks;

                const boostedByExplicitLinks = processedChunks.filter(c => c.softLinked && !c.groupBoosted);
                if (boostedByExplicitLinks.length > 0) {
                    addTrace(debugData, 'links', `Explicit links boosted ${boostedByExplicitLinks.length} chunks`, {});
                }
            }
        }
    }

    // Also process explicit chunk links when there are no groups at all
    // (This handles the case where allGroups.length === 0)
    if (allGroups.length === 0) {
        // PERF: Build metadata map once for chunks with links only
        const chunkMetadataMap = new Map();
        for (const chunk of processedChunks) {
            const meta = getChunkMetadata(chunk.hash, chunk.collectionId) || {};
            if (meta.links && meta.links.length > 0) {
                chunkMetadataMap.set(String(chunk.hash), meta);
            }
        }

        if (chunkMetadataMap.size > 0) {
            const linkResult = processChunkLinks(processedChunks, chunkMetadataMap, settings.group_soft_boost || 0.15);
            processedChunks = linkResult.chunks;

            const boostedByExplicitLinks = processedChunks.filter(c => c.softLinked && !c.groupBoosted);
            if (boostedByExplicitLinks.length > 0) {
                addTrace(debugData, 'links', `Explicit links boosted ${boostedByExplicitLinks.length} chunks`, {});
            }
        }
    }

    addTrace(debugData, 'groups', 'Groups and links processing complete', {
        before: beforeCount,
        after: processedChunks.length,
        groupsProcessed: allGroups.length
    });

    return processedChunks;
}

/**
 * Stage 9: Drop chunks whose source messages are already in the recent chat
 * context, so the prompt does not repeat what the model can already see.
 * A grouped chunk (conversation_turns / message_batch) is a duplicate only
 * when every message it covers is still visible.
 * @param {object[]} chunks Chunks to deduplicate
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings (uses deduplication_depth; 0 = whole chat)
 * @param {object} debugData Debug tracking object
 * @returns {{toInject: object[], skipped: object[]}}
 */
export function deduplicateChunks(chunks, chat, settings, debugData) {
    const depth = settings.deduplication_depth ?? 50;
    const recentMessages = depth > 0 && depth < chat.length ? chat.slice(-depth) : chat;

    const visibleHashes = new Set();
    for (const msg of recentMessages) {
        if (msg?.mes) visibleHashes.add(String(getStringHash(substituteParams(getTextWithoutAttachments(msg)))));
    }

    const isVisible = (chunk) => {
        if (visibleHashes.has(String(chunk.hash))) return true;
        const messageHashes = chunk.metadata?.messageHashes;
        return Array.isArray(messageHashes) && messageHashes.length > 0
            && messageHashes.every(hash => visibleHashes.has(String(hash)));
    };

    const toInject = [];
    const skipped = [];
    for (const chunk of chunks) {
        if (isVisible(chunk)) {
            skipped.push(chunk);
            recordChunkFate(debugData, chunk.hash, 'injection', 'skipped',
                'Already in current chat context - no injection needed', { score: chunk.score });
        } else {
            toInject.push(chunk);
        }
    }

    addTrace(debugData, 'injection', 'Deduplication complete', {
        deduplicationDepth: depth,
        checkedMessages: recentMessages.length,
        totalChunks: chunks.length,
        toInject: toInject.length,
        skippedDuplicates: skipped.length,
    });
    return { toInject, skipped };
}

/**
 * Builds the nested prompt structure with context and XML tags at each level.
 * Groups chunks by collection and applies wrapping in this order:
 * 1. Global wrapper (outermost)
 * 2. Collection wrapper (groups chunks from same collection)
 * 3. Chunk wrapper (innermost, per-chunk)
 *
 * @param {object[]} chunks Chunks to inject
 * @param {object} settings VectHare settings
 * @returns {string} Formatted injection text
 */
function buildNestedInjectionText(chunks, settings) {
    // Group chunks by collection
    const byCollection = new Map();
    for (const chunk of chunks) {
        const collId = chunk.collectionId || 'unknown';
        if (!byCollection.has(collId)) {
            byCollection.set(collId, []);
        }
        byCollection.get(collId).push(chunk);
    }

    // Build collection blocks
    const collectionBlocks = [];

    for (const [collectionId, collChunks] of byCollection) {
        // Get collection metadata for context/xmlTag
        const collMeta = getCollectionMeta(collectionId) || {};
        const collContext = collMeta.context ? substituteParams(collMeta.context) : '';
        const collXmlTag = collMeta.xmlTag || '';

        // Build chunk texts with per-chunk wrapping
        const chunkTexts = collChunks.map(chunk => {
            const chunkMeta = getChunkMetadata(chunk.hash, chunk.collectionId) || {};
            const chunkContext = chunkMeta.context ? substituteParams(chunkMeta.context) : '';
            const chunkXmlTag = chunkMeta.xmlTag || '';
            const text = chunk.text || '(text not available)';

            // Build chunk with optional wrapping
            let chunkBlock = '';

            if (chunkContext) {
                chunkBlock += chunkContext + '\n';
            }

            if (chunkXmlTag) {
                chunkBlock += `<${chunkXmlTag}>\n${text}\n</${chunkXmlTag}>`;
            } else {
                chunkBlock += text;
            }

            return chunkBlock;
        });

        // Join chunks within this collection
        let collectionBlock = chunkTexts.join('\n\n');

        // Apply collection-level wrapping
        if (collContext) {
            collectionBlock = collContext + '\n\n' + collectionBlock;
        }

        if (collXmlTag) {
            collectionBlock = `<${collXmlTag}>\n${collectionBlock}\n</${collXmlTag}>`;
        }

        collectionBlocks.push(collectionBlock);
    }

    // Join all collection blocks
    let fullText = collectionBlocks.join('\n\n');

    // Apply global-level wrapping
    const globalContext = settings.rag_context ? substituteParams(settings.rag_context) : '';
    const globalXmlTag = settings.rag_xml_tag || '';

    if (globalContext) {
        fullText = globalContext + '\n\n' + fullText;
    }

    if (globalXmlTag) {
        fullText = `<${globalXmlTag}>\n${fullText}\n</${globalXmlTag}>`;
    }

    return fullText;
}

/**
 * Resolves the effective injection position for a chunk using cascade:
 * chunk → collection → global
 * @param {object} chunk Chunk with collectionId
 * @param {object} settings VectHare settings
 * @returns {{position: number, depth: number}} Resolved position and depth
 */
function resolveChunkInjectionPosition(chunk, settings) {
    const chunkMeta = getChunkMetadata(chunk.hash, chunk.collectionId) || {};
    const collMeta = getCollectionMeta(chunk.collectionId) || {};

    // Cascade: chunk → collection → global
    const position = chunkMeta.position ?? collMeta.position ?? settings.position ?? 0;
    const depth = chunkMeta.depth ?? collMeta.depth ?? settings.depth ?? 2;

    return { position, depth };
}

/**
 * Stage 8: Format and inject chunks into prompt
 * Supports per-chunk/per-collection injection positions via cascade resolution.
 * Groups chunks by their resolved position+depth and creates separate injections.
 *
 * @param {object[]} chunksToInject Chunks to inject
 * @param {object} settings VectHare settings
 * @param {object} debugData Debug tracking object
 * @returns {{verified: boolean, text: string}} Injection result
 */
function injectChunksIntoPrompt(chunksToInject, settings, debugData) {
    // Control print: Log chunks QUEUED for injection (not yet injected)
    logger.debug(`[VectHare Injection Control] Preparing to inject ${chunksToInject.length} chunks`);
    logger.debug('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    let emptyTextCount = 0;
    chunksToInject.forEach((chunk, idx) => {
        const textLength = chunk.text?.length || 0;
        const hasValidText = textLength > 0 && chunk.text !== '(text not found)' && chunk.text !== '(text not available)';
        if (!hasValidText) emptyTextCount++;

        logger.debug(`  [${idx + 1}/${chunksToInject.length}] CHUNK QUEUED FOR INJECTION ${!hasValidText ? '⚠️ EMPTY/INVALID TEXT' : ''}`);
        logger.debug(`      Hash: ${chunk.hash}`);
        logger.debug(`      Score: ${chunk.score?.toFixed(4)}`);
        logger.debug(`      Collection: ${chunk.collectionId}`);
        logger.debug(`      Text length: ${textLength} chars ${!hasValidText ? '⚠️' : '✓'}`);
        logger.trace('Queued chunk content', { text: chunk.text });
        logger.debug('      ─────────────────────────────────────────────────────────────────');
    });
    if (emptyTextCount > 0) {
        console.warn(`[VectHare Injection Control] ⚠️ WARNING: ${emptyTextCount}/${chunksToInject.length} chunks have empty or placeholder text!`);
    }
    logger.debug('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    // Group chunks by resolved injection position+depth
    const positionGroups = new Map(); // "position:depth" → chunks[]

    for (const chunk of chunksToInject) {
        const { position, depth } = resolveChunkInjectionPosition(chunk, settings);
        const key = `${position}:${depth}`;

        if (!positionGroups.has(key)) {
            positionGroups.set(key, { position, depth, chunks: [] });
        }
        positionGroups.get(key).chunks.push(chunk);
    }

    // If all chunks go to the same position, use the simple single-injection path
    if (positionGroups.size === 1) {
        const group = positionGroups.values().next().value;
        const insertedText = buildNestedInjectionText(group.chunks, settings);

        logger.debug(`[VectHare Injection Control] Single position injection: position="${group.position}", depth=${group.depth}, chunks=${group.chunks.length}, textLength=${insertedText.length}`);
        logger.trace('Injection content', { text: insertedText });

        setExtensionPrompt(EXTENSION_PROMPT_TAG, insertedText, group.position, group.depth, false);

        // Verify injection
        const verifiedPrompt = extension_prompts[EXTENSION_PROMPT_TAG];
        const injectionVerified = verifiedPrompt && verifiedPrompt.value === insertedText;

        logger.debug(`[VectHare Injection Control] Injection verification: ${injectionVerified ? '✓ PASSED' : '✗ FAILED'}`);
        logger.debug(`[VectHare Injection Control] extension_prompts[${EXTENSION_PROMPT_TAG}]:`, {
            exists: !!verifiedPrompt,
            valueLength: verifiedPrompt?.value?.length,
            position: verifiedPrompt?.position,
            depth: verifiedPrompt?.depth,
            valuePreview: verifiedPrompt?.value?.substring(0, 100)
        });

        if (!injectionVerified) {
            console.warn('VectHare: ⚠️ Injection verification failed!', {
                expected: insertedText.substring(0, 100) + '...',
                actual: verifiedPrompt?.value?.substring(0, 100) + '...',
                promptExists: !!verifiedPrompt
            });
        }

        // Record final fate for injected chunks
        group.chunks.forEach(chunk => {
            recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
                score: chunk.score,
                collectionId: chunk.collectionId
            });
        });

        return { verified: injectionVerified, text: insertedText };
    }

    // Multiple injection positions - create separate extension prompts for each
    logger.debug(`[VectHare Injection Control] Multiple position injection: ${positionGroups.size} different positions`);

    // Clear the main tag first (will be unused when multi-position)
    setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);

    let allVerified = true;
    const allTexts = [];
    let groupIndex = 0;

    for (const [key, group] of positionGroups) {
        // Build text for this position group (no global wrapper - that goes on outermost only)
        const groupSettings = { ...settings, rag_context: '', rag_xml_tag: '' };
        const groupText = buildNestedInjectionText(group.chunks, groupSettings);

        logger.debug(`[VectHare Injection Control] Position group ${groupIndex + 1}/${positionGroups.size}: key="${key}", chunks=${group.chunks.length}, textLength=${groupText.length}`);
        group.chunks.forEach((chunk, idx) => {
            logger.debug(`    [${idx + 1}/${group.chunks.length}] Hash: ${chunk.hash}, Score: ${chunk.score?.toFixed(4)}`);
        });

        // Use unique tag per position group
        const tag = `${EXTENSION_PROMPT_TAG}_pos${groupIndex}`;

        setExtensionPrompt(tag, groupText, group.position, group.depth, false);

        // Verify
        const verifiedPrompt = extension_prompts[tag];
        const verified = verifiedPrompt && verifiedPrompt.value === groupText;

        logger.debug(`[VectHare Injection Control] Position group ${groupIndex + 1} verification: ${verified ? '✓ PASSED' : '✗ FAILED'}`);

        if (!verified) {
            console.warn(`VectHare: ⚠️ Injection verification failed for position ${key}`, {
                tag,
                expected: groupText.substring(0, 100) + '...',
                actual: verifiedPrompt?.value?.substring(0, 100) + '...'
            });
            allVerified = false;
        }

        // Record fates
        group.chunks.forEach(chunk => {
            recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
                score: chunk.score,
                collectionId: chunk.collectionId,
                position: group.position,
                depth: group.depth
            });
        });

        allTexts.push(groupText);
        groupIndex++;
    }

    logger.debug(`[VectHare Injection Control] Injection complete: ${allVerified ? '✓ All verified' : '✗ Some failed'}, ${allTexts.length} groups`);

    return {
        verified: allVerified,
        text: allTexts.join('\n\n---\n\n') // Combine for debug output
    };
}

/**
 * Picks hidden messages to bring back word for word. The text comes from the
 * live chat, so edited or swiped-away versions can never be injected.
 */
export function selectRecallChunks(chunks, visibleChat, settings, fullChat = getContext().chat ?? visibleChat, onSkip) {
    if (!chunks.length) return [];
    const messageHash = msg => String(getStringHash(substituteParams(getTextWithoutAttachments(msg))));
    const visibleHashes = new Set();
    const visibleExtras = new Set();
    for (const msg of visibleChat) {
        if (msg?.mes) visibleHashes.add(messageHash(msg));
        // ST applies prompt regexes to shallow copies. Their text can
        // change, but the extra object still identifies a visible source.
        if (msg?.extra) visibleExtras.add(msg.extra);
    }
    const candidates = new Set(chunks.map(chunk => String(chunk.hash)));
    const quoted = quotedOriginals();
    const hiddenByHash = new Map();
    fullChat.forEach((msg, index) => {
        if (!canIndexMessage(msg) || visibleExtras.has(msg.extra)) return;
        if (settings.swipeTarget === msg || quoted.get(index)?.endsWith(': ' + msg.mes.trim())) return;
        const hash = messageHash(msg);
        if (candidates.has(hash) && !visibleHashes.has(hash) && !hiddenByHash.has(hash)) hiddenByHash.set(hash, { msg, index });
    });

    const limit = Math.max(0, Math.trunc(settings.chat_recall_k ?? 3));
    let remainingChars = Math.max(0, Math.trunc(settings.chat_recall_max_chars ?? 8000));
    const recalled = [];
    const used = new Set();
    for (const chunk of [...chunks].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))) {
        if (recalled.length >= limit) {
            onSkip?.(chunk, 'recallCount', `Limit ${limit}`);
            continue;
        }
        const source = hiddenByHash.get(String(chunk.hash));
        if (!source || used.has(source)) {
            onSkip?.(chunk, 'recallSource');
            continue;
        }
        const text = `[Recalled from earlier in this chat — message ${source.index}]\n${substituteParams(getTextWithoutAttachments(source.msg)).trim()}`;
        if (text.length > remainingChars) {
            onSkip?.(chunk, 'recallChars', `Needs ${text.length} characters, ${remainingChars} remaining`);
            continue;
        }
        remainingChars -= text.length;
        used.add(source);
        recalled.push({ ...chunk, text, messageIndex: source.index });
    }
    return recalled.sort((a, b) => a.messageIndex - b.messageIndex);
}

function compareStableChunks(a, b) {
    const left = `${a.collectionId}\0${a.hash}`;
    const right = `${b.collectionId}\0${b.hash}`;
    return left < right ? -1 : left > right ? 1 : 0;
}

/** Returns the lore to reinject, reselecting only when the prompt cache is already lost or stale. */
function resolveStickyLore(selected, settings, finalK, activeCollections) {
    const fullChat = getContext().chat ?? [];
    const signature = JSON.stringify([
        getCurrentChatId(),
        fullChat.filter(msg => msg?.is_system).length,
        [...activeCollections].sort(),
        finalK,
        settings.position, settings.depth, settings.score_threshold,
        settings.rag_context, settings.rag_xml_tag,
        normalizeQueryDepth(settings.query), settings.query_tail_chars, settings.keyword_scan_messages, settings.embedding_query_prefix,
        settings.summary_context_chars, settings.lore_max_tokens,
        settings.source, settings.vector_backend, settings.hybrid_search_enabled, settings.hybrid_fusion_method,
        settings.keyword_scoring_method, settings.temporal_decay?.enabled, settings.chat_recall_enabled,
        Object.keys(dedupDefaults).map(key => settings[key] ?? dedupDefaults[key]),
    ]);
    // Counting user messages leaves swipes and regenerates out of the age.
    const userTurns = fullChat.filter(msg => msg?.is_user).length;
    const age = stickyLore ? userTurns - stickyLore.userTurns : 0;
    const stale = !stickyLore
        || stickyLore.signature !== signature
        || age < 0
        || age >= Math.max(1, Math.trunc(settings.sticky_max_age_turns ?? 8))
        || filterManuallyDisabledChunks(stickyLore.chunks).length !== stickyLore.chunks.length;
    if (stale) {
        // An empty pick may be a passing backend failure, so it is never kept.
        stickyLore = selected.length
            ? { signature, userTurns, chunks: [...selected].sort(compareStableChunks) }
            : null;
    }
    return stickyLore?.chunks ?? [];
}

/**
 * Splits selected chunks into the block that must stay byte-identical, small
 * per-turn additions, and recalled chat messages.
 */
function planInjection(chunks, chat, settings, finalK, activeCollections, onSkip) {
    // Validate recalled messages against live history before they compete for
    // a slot. Their character limit is separate from the lore token limit.
    const recallOn = settings.chat_recall_enabled === true;
    const recalled = recallOn ? selectRecallChunks(chunks.filter(isRecallChunk), chat, settings, undefined, onSkip) : [];
    const ordinary = recallOn ? chunks.filter(chunk => !isRecallChunk(chunk)) : chunks;
    const recallSet = new Set(recalled);
    const budget = {
        rules: settings,
        onSkip,
        maxTokens: settings.lore_max_tokens,
        tokenCost: chunk => recallSet.has(chunk) ? 0 : estimateChunkTokens(chunk),
    };
    const ranked = selectFinalChunks([...ordinary, ...recalled], finalK, budget);
    const selected = ranked.filter(chunk => !recallSet.has(chunk));
    const recall = recalled.filter(chunk => ranked.includes(chunk));
    if (settings.sticky_lore === false) {
        resetStickyLore();
        return { stable: selected, delta: [], recall };
    }

    const lore = selected.filter(chunk => !isChatChunk(chunk));
    const cached = resolveStickyLore(lore, settings, finalK, activeCollections);
    // Recognize a cached copy of the same hit without merging distinct
    // equal-text entries when the user has disabled text matching.
    const cacheKey = chunk => settings.dedup_text === false
        ? JSON.stringify([chunk.collectionId, chunk.hash, chunk.text])
        : chunk.text;
    const stableKeys = new Set(cached.map(cacheKey));
    const deltaLimit = Math.max(0, Math.trunc(settings.sticky_delta_k ?? 4));
    const deltaMaxTokens = Math.max(0, Math.trunc(settings.sticky_delta_max_tokens ?? 1200));
    let deltaTokens = 0;
    let semanticAdded = 0;
    // A newly named character must appear now, whatever its size.
    const newLore = lore.filter(chunk => {
        if (stableKeys.has(cacheKey(chunk))) {
            onSkip(chunk, 'sticky');
            return false;
        }
        if (isNamedChunk(chunk)) return true;
        const cost = estimateChunkTokens(chunk);
        if (semanticAdded >= deltaLimit || (deltaMaxTokens > 0 && deltaTokens + cost > deltaMaxTokens)) {
            onSkip(chunk, semanticAdded >= deltaLimit ? 'deltaCount' : 'deltaTokens');
            return false;
        }
        semanticAdded++;
        deltaTokens += cost;
        return true;
    });
    const chatHits = selected.filter(isChatChunk);
    const delta = [...newLore, ...chatHits];

    // Current named hits and chat messages that won a slot take precedence,
    // then cached lore, then optional semantic additions. Use current keyword
    // flags for cached entries named this turn without reordering the block.
    const named = new Map(lore.filter(isNamedChunk).map(chunk => [cacheKey(chunk), chunk]));
    const stable = cached.map(chunk => named.get(cacheKey(chunk)) ?? chunk);
    const current = new Set([...named.values(), ...chatHits, ...recall]);
    const stableSet = new Set(stable);
    const kept = new Set(selectFinalChunks([...stable, ...delta, ...recall], finalK, {
        ...budget,
        priority: chunk => current.has(chunk) ? 2 : stableSet.has(chunk) ? 1 : 0,
    }));
    return {
        stable: stable.filter(chunk => kept.has(chunk)),
        delta: delta.filter(chunk => kept.has(chunk)),
        recall: recall.filter(chunk => kept.has(chunk)),
    };
}

// Blocks that change every turn go after the newest message (depth 0). Sliding-window
// models such as Gemma can only reuse the cache up to llama.cpp's last checkpoint, kept
// one micro-batch before the end; at depth 1 the next turn always starts before it and
// the reprocessed span grows every turn. Measured 2026-11-22: depth 1 went 627→1712
// tokens over four turns, depth 0 stayed flat while the block fit in one micro-batch.
const PER_TURN_DEPTH = 0;

function injectInChatBlock(tag, text) {
    setExtensionPrompt(tag, text, extension_prompt_types.IN_CHAT, PER_TURN_DEPTH, false);
}

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================

/**
 * Searches for and injects relevant past messages from ALL enabled collections
 * This includes chat collections (if enabled_chats is true) AND any other
 * enabled collections like lorebooks, documents, character files, etc.
 *
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings
 * @param {string} type Generation type
 * @param {boolean} worldInfoHookAvailable Whether the host supplies a separate World Info scan
 * @param {object} options Generation lifecycle callbacks
 */
export async function rearrangeChat(chat, settings, type, worldInfoHookAvailable = false, { onCurrent } = {}) {
    const completed = await retrieval.run(async (signal, current) => {
        const options = { ...settings, embedding_signal: signal, native_score_threshold: settings.score_threshold ?? 0 };
        if (type === 'swipe') options.swipeTarget = getContext().chat?.at(-1);
        await retrieveForPrompt(chat, options, type, worldInfoHookAvailable, current);
    });
    if (completed) onCurrent?.(type);
}

const retrieval = retrievalRun('Chat retrieval');

function clearPromptBlocks(settings) {
    // Clear all prompts before early returns. A previous turn may have
    // used many more position/depth combinations, or the host may skip WI.
    setExtensionPrompt(EXTENSION_PROMPT_TAG, '', settings.position, settings.depth, false);
    setExtensionPrompt(WORLD_INFO_PROMPT_TAG, '', settings.position, settings.depth, false);
    for (const tag of Object.keys(extension_prompts)) {
        if (tag.startsWith(`${EXTENSION_PROMPT_TAG}_pos`)) {
            setExtensionPrompt(tag, '', 0, 0, false);
        }
    }
    injectInChatBlock(DELTA_PROMPT_TAG, '');
    injectInChatBlock(RECALL_PROMPT_TAG, '');
}

/** Invalidate prompt and index work when history is rewritten or replaced. */
export function invalidateChat(settings) {
    syncController?.abort();
    retrieval.cancel();
    resetStickyLore();
    clearPromptBlocks(settings);
    clearSearchDebug();
    window.VectHare_LastSearch = null;
    window.VectHare_ActivationHistory = {};
}

async function retrieveForPrompt(chat, settings, type, worldInfoHookAvailable, current) {
    configureLogger({ level: settings.log_level || 'info', content: settings.log_content === true });
    const retrievalStarted = performance.now();
    logger.debug('Retrieval started', { type, chatLength: chat?.length || 0 });

    try {
        clearPromptBlocks(settings);
        if (type === 'quiet') {
            logger.debug('VectHare: Skipping quiet prompt');
            return;
        }

        if (!getCurrentChatId() || !Array.isArray(chat)) {
            logger.debug('VectHare: No chat selected');
            return;
        }

        const minChatLength = settings.min_chat_length ?? 0;
        if (minChatLength > 0 && chat.length < minChatLength) {
            console.warn(`⚠️ VectHare: Not enough messages to inject chunks (${chat.length} < ${minChatLength})`);
            logger.debug(`   💡 You need at least ${minChatLength} messages before chunk injection starts`);
            return;
        }

        // === STAGE 1: Gather collections to query ===
        const collectionsToQuery = gatherCollectionsToQuery(settings);
        if (!collectionsToQuery.length) {
            logger.debug('VectHare: No regular collections to query');
            return;
        }
        logger.debug(`VectHare: Will query ${collectionsToQuery.length} collections:`, collectionsToQuery);

        // === STAGE 2: Build search query ===
        const memoryText = readSummaryMemory(settings);
        const turnQueries = buildSearchQueries(chat, settings);
        const searchMemory = !!memoryText && !turnQueries.includes(memoryText);
        const searchQueries = searchMemory ? [...turnQueries, memoryText] : turnQueries;
        const queryText = searchQueries.join('\n');
        if (searchQueries.length === 0) {
            logger.debug('VectHare: No text to query');
            return;
        }

        // === STAGE 2.5: Extract keywords from query message ===
        const extractionLevel = settings.keyword_extraction_level || 'balanced';
        const keywordScanText = buildKeywordScanText(chat, settings);
        const queryKeywords = extractChatKeywords(keywordScanText, {
            level: extractionLevel,
            settings,
            baseWeight: settings.keyword_boost_base_weight || 1.5
        });
        const queryKeywordTexts = queryKeywords.map(kw => kw.text.toLowerCase());
        logger.debug(`VectHare: Extracted ${queryKeywords.length} keywords from query:`, queryKeywordTexts);

        // === STAGE 3: Filter by activation conditions ===
        const collectionDecisions = [];
        const searchContext = buildSearchContext(chat, normalizeQueryDepth(settings.query), [], {
            generationType: type || 'normal',
            isGroupChat: getContext().groupId != null,
            currentCharacter: getContext().name2 || null,
            activeLorebookEntries: [],
            currentChatId: getCurrentChatId(),
            currentCharacterId: getContext().characterId ?? null,
            collectionDecisions
        });
        searchContext.collectionDecisions = collectionDecisions;
        // Evaluate exclusivity before routing lorebooks to the WI scan. Querying
        // them again here would bypass their caps and duplicate prompt entries.
        const activated = await filterActiveCollections(collectionsToQuery, searchContext);
        if (!current()) return;
        const regular = worldInfoHookAvailable && settings.enabled_world_info
            ? activated.filter(id => parseCollectionId(parseRegistryKey(id).collectionId).type !== 'lorebook')
            : activated;
        const activeCollections = withChatRecallCollection(regular, settings);
        if (!activeCollections.length) {
            logger.debug('VectHare: No collections passed activation conditions');
            return;
        }
        logger.debug(`✅ VectHare: ${activeCollections.length} collections passed activation filters:`, activeCollections);

        // === INITIALIZE DEBUG DATA ===
        const debugData = createDebugData();
        debugData.query = queryText;
        debugData.queryKeywords = queryKeywordTexts;
        debugData.collectionId = activeCollections.join(', ');
        debugData.collectionsQueried = activeCollections;
        debugData.collectionDecisions = collectionDecisions;
        const { candidateK, rerankK, finalK, candidateKMax } = resolveRetrievalBudgets(settings);
        debugData.settings = {
            threshold: settings.score_threshold,
            topK: finalK,
            candidateK,
            rerankK,
            temporal_decay: settings.temporal_decay,
            protect: settings.protect,
            chatLength: chat.length
        };

        addTrace(debugData, 'init', 'Pipeline started', {
            collectionsQueried: activeCollections,
            queryLength: queryText.length,
            threshold: settings.score_threshold,
            finalK,
            candidateK,
            candidateKMax,
            rerankK,
            protect: settings.protect
        });

        // === STAGE 4: Query all collections and merge results ===
        const backendStarted = performance.now();
        // The memory summarizes this chat's hidden messages, so searching this chat
        // with it finds exactly the messages it already covers and recalls them twice.
        const queryPlan = searchMemory ? [
            ...turnQueries,
            { text: memoryText, collections: activeCollections.filter(id => !isCurrentChatCollection(id)) },
        ] : turnQueries;
        let chunks = await queryAndMergeCollections(activeCollections, queryPlan, settings, chat, debugData);
        if (!current()) return;
        const backendLatencyMs = performance.now() - backendStarted;
        const candidatesRetrieved = chunks.length;

        // Respect explicit entry state and activation conditions before keyword
        // promotion. A keyword can force relevance, but cannot enable an entry.
        chunks = await applyConditionsStage(chunks, chat, settings, debugData);
        if (!current()) return;
        debugData.stages.afterConditions = [...chunks];
        debugData.stats.afterConditions = chunks.length;

        // === STAGE 4.3: Boost chunks with matching query keywords ===
        if (chunks.length > 0) {
            // Recalled messages compete on meaning; their generated keywords must not force them in.
            const promotable = settings.chat_recall_enabled === true ? chunks.filter(chunk => !isRecallChunk(chunk)) : chunks;
            const keywordMatchCount = promoteKeywordMatches(promotable, keywordScanText, queryKeywordTexts);
            markMemoryKeywordMatches(promotable, readSummaryKeywordText(settings), settings.score_threshold || 0);

            for (const chunk of chunks.filter(item => item.keywordForceInjected)) {
                addTrace(debugData, 'keyword_boost', `Chunk promoted by ${chunk.matchedQueryKeywords.length} keyword(s)`, {
                    hash: chunk.hash,
                    matchedKeywords: chunk.matchedQueryKeywords,
                    newScore: 1.0,
                    oldScore: chunk.originalScore,
                });
            }

            if (keywordMatchCount > 0) {
                logger.debug(`VectHare: Boosted ${keywordMatchCount}/${chunks.length} chunks with matching keywords to 100% score`);
                debugData.stages.afterKeywordBoost = [...chunks];
                debugData.stats.keywordBoosted = keywordMatchCount;
                addTrace(debugData, 'keyword_boost', `Boosted ${keywordMatchCount} chunks with keyword matches`, {
                    totalChunks: chunks.length,
                    boostedCount: keywordMatchCount
                });
            } else {
                logger.debug(`VectHare: No chunks matched query keywords, all ${chunks.length} chunks keep original scores`);
            }
        }

        // Semantic World Info is queried from WORLDINFO_SCAN_DONE, after ST's
        // keyword scan has produced the authoritative active-entry set.
        logger.debug(`VectHare: Retrieved ${chunks.length} total chunks from ${activeCollections.length} collections`);

        debugData.stages.initial = [...chunks];
        debugData.stats.retrievedFromVector = chunks.length;

        // === STAGE 4.5: Expand summary chunks to parent chunks (dual-vector) ===
        const chunksBeforeExpansion = chunks.length;
        chunks = await expandSummaryChunks(chunks, activeCollections, settings, debugData);
        if (!current()) return;
        if (chunks.length !== chunksBeforeExpansion || chunks.some(c => c.expandedFromSummary)) {
            const expandedCount = chunks.filter(c => c.expandedFromSummary).length;
            logger.debug(`VectHare: Expanded ${expandedCount} summary chunks to parent text`);
            debugData.stages.afterSummaryExpansion = [...chunks];
            debugData.stats.summariesExpanded = expandedCount;
        }

        // === STAGE 6: Threshold filter ===
        const threshold = settings.score_threshold || 0;
        chunks = applyThresholdFilter(chunks, threshold, debugData);
        debugData.stages.afterThreshold = [...chunks];

        // === STAGE 7: Temporal decay ===
        chunks = applyTemporalDecayStage(chunks, chat, settings, threshold, debugData);
        debugData.stages.afterDecay = [...chunks];
        debugData.stats.afterDecay = chunks.length;

        // === STAGE 8.5: Chunk Groups and Links ===
        chunks = await applyGroupsAndLinksStage(chunks, activeCollections, settings, debugData);
        if (!current()) return;
        debugData.stages.afterGroups = [...chunks];
        debugData.stats.afterGroups = chunks.length;

        // === STAGE 8.7: Expensive reranking ===
        // Group/link boosts participate in candidate selection, while only the
        // explicitly budgeted prefix is sent to the external reranker.
        let rerankerLatencyMs = 0;
        if (settings.source === 'bananabread' && settings.bananabread_rerank && chunks.length > 0) {
            chunks.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
            const rerankCandidates = chunks.slice(0, rerankK);
            addTrace(debugData, 'rerank', 'Starting BananaBread reranking', {
                candidates: chunks.length,
                rerankK: rerankCandidates.length,
                query: queryText.substring(0, 100)
            });
            const rerankerStarted = performance.now();
            const reranked = await rerankWithBananaBread(queryText, rerankCandidates, settings);
            if (!current()) return;
            rerankerLatencyMs = performance.now() - rerankerStarted;
            chunks = [...reranked, ...chunks.slice(rerankK)];
            debugData.stages.afterRerank = [...chunks];
            addTrace(debugData, 'rerank', 'Reranking complete', { rerankedCount: reranked.length });
        }

        // Store for legacy visualizer
        window.VectHare_LastSearch = {
            chunks: chunks,
            query: queryText,
            timestamp: Date.now(),
            settings: { threshold: settings.score_threshold, topK: finalK, temporal_decay: settings.temporal_decay }
        };
        logger.debug(`VectHare: Stored ${chunks.length} chunks for visualizer`);

        // === STAGE 9: Deduplicate ===
        logger.debug(`[VectHare Deduplication] Starting with ${chunks.length} chunks before deduplication`);
        logger.debug(`[VectHare Deduplication] Current chat has ${chat.length} messages`);

        // The injection limit is deliberately enforced only now, after the last
        // ranking stage. Mandatory/group-linked members consume this same budget.
        const { toInject: freshChunks, skipped: skippedDuplicates } = deduplicateChunks(chunks, chat, settings, debugData);
        // Keep decisions local to this search. Sticky chunks can outlive a turn.
        const onSkip = (chunk, reason, detail = '', collision) => {
            if (collision) {
                debugData.collisions ??= [];
                debugData.collisions.push({ skipped: chunk, ...collision });
            }
            debugData.exclusions.push({ collectionId: chunk.collectionId, hash: chunk.hash, reason, detail });
        };
        for (const chunk of skippedDuplicates) onSkip(chunk, 'context');
        const { stable, delta, recall } = planInjection(freshChunks, chat, settings, finalK, activeCollections, onSkip);
        const chunksToInject = [...stable, ...delta, ...recall];

        logger.debug(`[VectHare Deduplication] After deduplication: ${chunksToInject.length} to inject, ${skippedDuplicates.length} skipped`);
        if (skippedDuplicates.length > 0) {
            logger.debug(`[VectHare Deduplication] Skipped chunks (already in chat):`);
            skippedDuplicates.forEach((chunk, idx) => {
                logger.trace('Skipped duplicate detail', { index: idx + 1, hash: chunk.hash, score: chunk.score, text: chunk.text });
            });
        }

        if (chunksToInject.length === 0) {
            logger.debug('VectHare: No chunks selected for injection');
            logger.debug(`   ${skippedDuplicates.length} chunks were skipped (already in current chat)`);
            debugData.stages.injected = [];
            debugData.stats.actuallyInjected = 0;
            debugData.stats.skippedDuplicates = skippedDuplicates.length;
            addTrace(debugData, 'injection', 'PIPELINE COMPLETE - NO INJECTION NEEDED', {
                reason: 'No chunks selected for injection',
                skippedCount: skippedDuplicates.length
            });
            debugData.timings = { totalLatencyMs: performance.now() - retrievalStarted, embeddingLatencyMs: 0, backendLatencyMs, rerankerLatencyMs };
            setLastSearchDebug(debugData);
            logger.info('Retrieval complete', { ...debugData.timings, collectionsSearched: activeCollections.length, candidatesRetrieved, candidatesInjected: 0, finalCharacterCount: 0 });
            return;
        }

        logger.debug(`[VectHare Deduplication] ✅ ${chunksToInject.length} chunks will proceed to injection`);

        // === STAGE 10: Inject into prompt ===
        const injection = stable.length ? injectChunksIntoPrompt(stable, settings, debugData) : { verified: true, text: '' };
        const deltaText = delta.length ? buildNestedInjectionText(delta, settings) : '';
        const recallText = recall.map(chunk => chunk.text).join('\n\n');
        injectInChatBlock(DELTA_PROMPT_TAG, deltaText);
        injectInChatBlock(RECALL_PROMPT_TAG, recallText);
        [...delta, ...recall].forEach(chunk => recordChunkFate(debugData, chunk.hash, 'final', 'injected', null, {
            score: chunk.score, collectionId: chunk.collectionId, position: extension_prompt_types.IN_CHAT, depth: PER_TURN_DEPTH,
        }));
        injection.text = [injection.text, deltaText, recallText].filter(Boolean).join('\n\n---\n\n');

        logger.debug(`\n✅ VectHare: Successfully injected ${chunksToInject.length} chunk(s) into prompt`);
        logger.debug(`   Verification: ${injection.verified ? '✓ PASSED' : '✗ FAILED'}`);
        logger.debug(`   Total characters injected: ${injection.text.length}\n`);

        // Finalize debug data
        debugData.stages.injected = chunksToInject;
        debugData.stats.actuallyInjected = chunksToInject.length;
        debugData.stats.skippedDuplicates = skippedDuplicates.length;
        debugData.injection = {
            verified: injection.verified,
            text: injection.text,
            position: settings.position,
            depth: settings.depth,
            promptTag: EXTENSION_PROMPT_TAG,
            charCount: injection.text.length
        };

        addTrace(debugData, 'final', 'PIPELINE COMPLETE - SUCCESS', {
            injectedCount: chunksToInject.length,
            skippedDuplicates: skippedDuplicates.length,
            injectedHashes: chunksToInject.map(c => c.hash),
            totalTokens: injection.text.length,
            position: settings.position,
            depth: settings.depth,
            verified: injection.verified
        });

        debugData.timings = { totalLatencyMs: performance.now() - retrievalStarted, embeddingLatencyMs: 0, backendLatencyMs, rerankerLatencyMs };
        setLastSearchDebug(debugData);
        logger.info('Retrieval complete', { ...debugData.timings, collectionsSearched: activeCollections.length, candidatesRetrieved, candidatesInjected: chunksToInject.length, finalCharacterCount: injection.text.length });

    } catch (error) {
        if (!current()) return;
        toastr.error(`Generation interceptor aborted: ${error.message}`, 'VectHare');
        console.error('VectHare: Failed to rearrange chat', error);
    }
}

/**
 * Vectorizes entire chat
 * @param {object} settings VectHare settings
 * @param {number} batchSize Batch size
 */
export async function vectorizeAll(settings, batchSize) {
    try {
        const chatId = getCurrentChatId();
        if (!chatId) {
            toastr.info('No chat selected', 'Vectorization aborted');
            return;
        }

        // Pre-flight check: verify backend is available before starting
        const backendName = settings.vector_backend || 'standard';
        const backendAvailable = await isBackendAvailable(backendName, settings);
        if (!backendAvailable) {
            toastr.error(
                `Backend "${backendName}" is not available. Check your settings or start the backend service.`,
                'Vectorization aborted'
            );
            console.error(`VectHare: Backend ${backendName} failed health check before vectorization`);
            return;
        }

        // Calculate total messages to vectorize
        const context = getContext();
        const totalMessages = context.chat ? context.chat.filter(x => !x.is_system).length : 0;

        // Show progress panel
        progressTracker.show('Vectorizing Chat', totalMessages, 'Messages');

        if (chatId !== getCurrentChatId()) {
            progressTracker.complete(false, 'Chat changed during vectorization');
            return;
        }
        const result = await synchronizeChat(settings, batchSize, true, true);
        if (result.remaining === -1) {
            progressTracker.complete(false, 'Blocked or disabled');
            return;
        }
        if (result.itemsFailed) {
            throw new Error(`${result.itemsFailed} of ${result.messagesProcessed} chunks failed`);
        }
        const { messagesProcessed: processedCount, chunksCreated: totalChunks } = result;
        progressTracker.complete(true, `Vectorized ${processedCount} messages (${totalChunks} chunks)`);
        toastr.success('Chat vectorized successfully', 'VectHare');
        logger.debug(`VectHare: Vectorization complete, ${totalChunks} chunks stored`);
    } catch (error) {
        console.error('VectHare: Failed to vectorize all', error);
        progressTracker.addError(error.message);
        progressTracker.complete(false, 'Vectorization failed');
        toastr.error(`Vectorization failed: ${error.message}`, 'VectHare');
    }
}

