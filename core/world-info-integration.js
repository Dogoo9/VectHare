/**
 * ============================================================================
 * VECTHARE WORLD INFO INTEGRATION
 * ============================================================================
 * Enhanced integration between vectorized lorebooks and ST's world info system
 * Provides semantic activation of WI entries based on vector similarity
 *
 * @author VectHare Team
 * @version 1.0.0
 * ============================================================================
 */

import { extension_settings, getContext } from '../../../../extensions.js';
import { retrievalRun } from './retrieval-run.js';
import { queryMultipleCollections } from './core-vector-api.js';
import {
    getCollectionMeta,
    getChatCollectionPolicy,
    isCollectionEnabled,
    shouldCollectionActivate,
    applyChatCollectionPolicy,
} from './collection-metadata.js';
import { buildLorebookCollectionId, parseCollectionId, parseRegistryKey } from './collection-ids.js';
import { eventSource, event_types, setExtensionPrompt, getCurrentChatId } from '../../../../../script.js';
import { normalizeQueryDepth, WORLD_INFO_PROMPT_TAG } from './constants.js';
import { buildSearchContext } from './conditional-activation.js';
import { loadWorldInfo } from '../../../../world-info.js';
import { logger } from '../utils/logger.js';

/**
 * The runtime settings object holds a snapshot of the registry array taken at
 * startup; registry cleanup replaces that array, so read the live one.
 */
function liveRegistry(settings) {
    return extension_settings?.vecthare?.vecthare_collection_registry ?? settings.vecthare_collection_registry ?? [];
}

function normalizeWorldInfoUid(uid) {
    return uid == null ? '' : String(uid).trim();
}

async function loadLiveLorebook(lorebookName) {
    try {
        const worldInfo = await loadWorldInfo(lorebookName);
        const entries = worldInfo?.entries;
        if (!entries || typeof entries !== 'object') {
            return { loaded: true, entriesByUid: new Map() };
        }

        const entriesByUid = new Map();
        for (const [entryKey, entry] of Object.entries(entries)) {
            if (!entry) continue;
            const uid = normalizeWorldInfoUid(entry.uid ?? entryKey);
            if (uid) entriesByUid.set(uid, entry);
        }
        return { loaded: true, entriesByUid };
    } catch (error) {
        console.warn(`VectHare: Could not load live lorebook "${lorebookName}"; using vector metadata:`, error);
        return { loaded: false, entriesByUid: new Map() };
    }
}

/**
 * Resolve a lorebook entry UID from vector metadata.
 * `entryUid` is the canonical field; `uid` and `hash` support older indexes.
 *
 * @param {object} metadata - Vector metadata for a lorebook entry
 * @returns {*} The stored entry UID, or undefined when none is available
 */
export function resolveEntryUid(metadata = {}) {
    return metadata.entryUid ?? metadata.uid ?? metadata.hash;
}

// ============================================================================
// WORLD INFO ACTIVATION HOOKS
// ============================================================================

/**
 * Get vectorized lorebook entries that should be activated based on semantic similarity
 * This function is called by ST's world info system to get additional entries to activate
 *
 * @param {string[]} recentMessages - Recent chat messages to use as query
 * @param {object[]} activeEntries - Currently active WI entries (from keyword matching)
 * @param {object} settings - VectHare settings
 * @returns {Promise<object[]>} Array of WI entries to activate { uid, key, content, score }
 */
export async function getSemanticWorldInfoEntries(recentMessages, activeEntries, settings) {
    activeEntries = normalizeActiveLorebookEntries(activeEntries);
    if (!settings.enabled_world_info) {
        return [];
    }

    // Build search query from recent messages
    const query = recentMessages.slice(-settings.world_info_query_depth || -3).join('\n');
    if (!query.trim()) {
        return [];
    }

    logger.debug(`VectHare: Querying vectorized lorebooks for semantic WI activation...`);

    const semanticEntries = [];
    // Lower threshold for hybrid search since RRF fusion produces lower absolute scores
    const baseThreshold = settings.world_info_threshold ?? 0.3;
    const threshold = settings.hybrid_search_enabled ? baseThreshold * 0.8 : baseThreshold;
    const perBookK = Math.max(1, Number.parseInt(settings.world_info_top_k, 10) || 3);
    const maxEntries = Math.max(0, Number.parseInt(settings.world_info_max_entries ?? 10, 10));
    if (!maxEntries) return [];
    // A wider candidate search can backfill disabled or deleted entries.
    // Both output limits still apply after live filtering and deduplication.
    const candidateK = settings.world_info_enabled_for_all ? Math.max(perBookK, maxEntries) : perBookK;

    // Build search context for activation filter evaluation
    const context = getContext();
    const searchContext = buildSearchContext(
        context.chat || [],
        normalizeQueryDepth(settings.query),
        recentMessages,
        {
            generationType: 'normal',
            isGroupChat: context.groupId != null,
            currentCharacter: context.name2 || null,
            activeLorebookEntries: activeEntries,
            currentChatId: getCurrentChatId(),
            currentCharacterId: context.characterId ?? null
        }
    );

    // Get all enabled lorebook collections that pass activation filters
    const lorebookCollections = await getEnabledLorebookCollections(settings, searchContext);

    // Query every lorebook collection in one call: queryMultipleCollections
    // embeds the query once per embedding profile instead of once per lorebook.
    const targets = lorebookCollections.map(collection => {
        // collection.id may be a registry key like 'backend:source:collectionId'
        const parsed = parseRegistryKey(collection.id || collection.registryKey || '');
        return { collection, rawCollectionId: parsed.collectionId || collection.id };
    });
    // Do not strip namespaces before resolution. Two providers can hold
    // different books under the same physical collection name.
    const ids = [...new Set(targets.map(t => t.collection.id))];
    let resultMap = {};
    if (ids.length > 0) {
        try {
            // Threshold is applied below, after keyword boosting has run.
            resultMap = await queryMultipleCollections(ids, query, candidateK, 0, { ...settings, native_score_threshold: threshold });
        } catch (error) {
            console.warn('VectHare: Failed to query lorebook collections:', error);
        }
    }
    // A vector hit identifies a candidate only. The live lorebook is
    // authoritative for runtime eligibility, content, and trigger keys.
    if (settings.embedding_signal?.aborted) return [];
    const books = new Map();
    const liveLorebooks = await Promise.all(targets.map(({ collection }) => {
        if (!books.has(collection.name)) books.set(collection.name, loadLiveLorebook(collection.name));
        return books.get(collection.name);
    }));
    if (settings.embedding_signal?.aborted) return [];

    targets.forEach(({ collection, rawCollectionId }, targetIndex) => {
        const results = resultMap[collection.id];
        if (results?.error) {
            console.warn(`VectHare: Failed to query lorebook collection ${collection.id}:`, results.error);
            return;
        }
        const liveLorebook = liveLorebooks[targetIndex];
        if (results && results.metadata) {
            for (let i = 0; i < results.metadata.length; i++) {
                const meta = results.metadata[i];
                const score = meta.score || 0;

                if (score >= threshold) {
                    const storedUid = resolveEntryUid(meta);
                    const liveEntry = liveLorebook.entriesByUid.get(normalizeWorldInfoUid(storedUid));
                    const liveContent = typeof liveEntry?.content === 'string' ? liveEntry.content.trim() : liveEntry?.content;
                    const storedDisabled = meta.disabled === true || meta.metadata?.disabled === true;
                    if ((liveLorebook.loaded && (!liveEntry || liveEntry.disable === true || !liveContent)) ||
                        (!liveLorebook.loaded && storedDisabled)) {
                        continue;
                    }

                    // Extract WI entry data from metadata
                    const entry = {
                        uid: liveEntry?.uid ?? storedUid,
                        key: liveEntry?.key ?? meta.keywords ?? meta.entryName ?? [],
                        content: liveEntry?.content ?? meta.text ?? '',
                        score: score,
                        lorebookName: collection.name,
                        collectionId: rawCollectionId,
                        registryKey: collection.id, // preserve registry key for metadata lookups
                        vectorActivated: true,
                        metadata: meta
                    };

                    semanticEntries.push(entry);
                    // Format key for display - handle arrays of strings or objects
                    const keyDisplay = Array.isArray(entry.key)
                        ? entry.key.map(k => typeof k === 'object' ? (k.text || k.keyword || JSON.stringify(k)) : k).join(', ')
                        : (entry.key || 'unknown');
                    logger.debug(`VectHare: Semantic WI activation: "${keyDisplay}" (score: ${score.toFixed(3)})`);
                }
            }
        }
    });

    // Sort by score descending
    semanticEntries.sort((a, b) => b.score - a.score);

    const limitedEntries = selectWorldInfoEntries(
        semanticEntries, settings.world_info_enabled_for_all ? [] : activeEntries, perBookK, maxEntries,
    );
    logger.debug(`VectHare: Selected ${limitedEntries.length} of ${semanticEntries.length} semantic WI entries`);
    return limitedEntries;
}

/**
 * Convert the entries exposed by SillyTavern's World Info scan into the stable
 * representation used by VectHare conditionals and semantic de-duplication.
 * ST currently supplies entry objects, usually from a Map keyed by
 * `<world>.<uid>`, but accepting arrays keeps this adapter compatible with the
 * WORLD_INFO_ACTIVATED event and older hosts.
 *
 * @param {Map|Set|object[]|object|null|undefined} activeEntries
 * @returns {Array<{uid: string|number, key: string|string[], content: string, lorebookName: string, world: string}>}
 */
export function normalizeActiveLorebookEntries(activeEntries) {
    let entries;
    if (activeEntries instanceof Map) entries = [...activeEntries.values()];
    else if (activeEntries instanceof Set) entries = [...activeEntries.values()];
    else if (Array.isArray(activeEntries)) entries = activeEntries;
    else if (activeEntries && typeof activeEntries === 'object') entries = Object.values(activeEntries);
    else entries = [];

    return entries.filter(entry => entry && typeof entry === 'object').map(entry => {
        const lorebookName = String(entry.lorebookName ?? entry.world ?? entry.book ?? entry.source ?? '');
        return {
            ...entry,
            uid: entry.uid ?? entry.id ?? '',
            key: entry.key ?? entry.keys ?? entry.keywords ?? [],
            content: String(entry.content ?? entry.text ?? ''),
            lorebookName,
            world: String(entry.world ?? lorebookName),
        };
    });
}

/**
 * Get all enabled lorebook collections that pass activation filters
 * @param {object} settings - VectHare settings
 * @param {object} searchContext - Search context for activation filter evaluation
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
async function getEnabledLorebookCollections(settings, searchContext) {
    const collections = [];
    const chatId = searchContext?.currentChatId || getCurrentChatId();
    const { selectedCollections } = getChatCollectionPolicy(chatId);
    const collectionRegistry = applyChatCollectionPolicy(
        [...new Set([...liveRegistry(settings), ...selectedCollections])],
        chatId,
        { lorebooksOnly: true }
    );

    for (const collectionId of collectionRegistry) {
        // Check if this is a lorebook collection
        if (parseCollectionId(parseRegistryKey(collectionId).collectionId).type !== 'lorebook') {
            continue;
        }

        // Check if collection is enabled
        if (!isCollectionEnabled(collectionId, settings)) {
            continue;
        }

        // Check if collection passes activation filters
        const passesActivation = await shouldCollectionActivate(collectionId, searchContext);
        if (!passesActivation) {
            logger.debug(`VectHare WI: Lorebook collection ${collectionId} did not pass activation filters, skipping`);
            continue;
        }

        // Get collection metadata
        const meta = getCollectionMeta(collectionId);
        const name = meta?.sourceName || parseRegistryKey(collectionId).collectionId;

        collections.push({ id: collectionId, name });
    }

    const exclusiveCollections = collections.filter(collection => {
        const meta = getCollectionMeta(collection.id);
        return meta?.exclusiveWhenActive === true;
    });

    if (exclusiveCollections.length > 0) {
        const exclusiveIds = new Set(exclusiveCollections.map(collection => collection.id));
        const filteredCollections = collections.filter(collection => exclusiveIds.has(collection.id));
        logger.debug(`VectHare WI: Exclusive lorebook collection active, suppressing ${collections.length - filteredCollections.length} other lorebook collection(s)`);
        return filteredCollections;
    }

    logger.debug(`VectHare WI: ${collections.length} lorebook collection(s) passed activation filters`);
    return collections;
}

/** Select in score order. UIDs and per-book limits span all indexes of the same lorebook. */
function selectWorldInfoEntries(semanticEntries, activeEntries, perBookK, maxEntries) {
    const activeBooksByUid = new Map();
    for (const entry of activeEntries) {
        const uid = normalizeWorldInfoUid(resolveEntryUid(entry));
        if (!uid) continue;
        if (!activeBooksByUid.has(uid)) activeBooksByUid.set(uid, new Set());
        activeBooksByUid.get(uid).add(entry.lorebookName);
    }
    const activeContents = new Set(activeEntries.map(e => e.content?.trim().toLowerCase()));
    const selectedByBook = new Map();
    const selected = [];
    for (const entry of semanticEntries) {
        const book = entry.lorebookName;
        const uid = normalizeWorldInfoUid(entry.uid);
        const activeBooks = activeBooksByUid.get(uid);
        // Older hosts sometimes provide only a UID without its world.
        if (activeBooks?.has(book) || activeBooks?.has('')) continue;
        const content = entry.content?.trim().toLowerCase();
        if (content && activeContents.has(content)) continue;

        if (!selectedByBook.has(book)) selectedByBook.set(book, new Set());
        const seen = selectedByBook.get(book);
        if (seen.size >= perBookK || seen.has(uid)) continue;
        seen.add(uid || entry);
        selected.push(entry);
        if (selected.length === maxEntries) break;
    }
    return selected;
}

// ============================================================================
// LOREBOOK VECTORIZATION HELPERS
// ============================================================================

/**
 * Check if a lorebook is already vectorized
 * @param {string} lorebookName - Name of the lorebook
 * @param {object} settings - VectHare settings
 * @returns {boolean}
 */
export function isLorebookVectorized(lorebookName, settings) {
    const collectionId = buildLorebookCollectionId(lorebookName, 'global');
    const collectionRegistry = liveRegistry(settings);
    return collectionRegistry.includes(collectionId);
}

/**
 * Get vectorization status for all lorebooks
 * @param {string[]} lorebookNames - Array of lorebook names
 * @param {object} settings - VectHare settings
 * @returns {Map<string, boolean>} Map of lorebook name -> is vectorized
 */
export function getLorebooksVectorizationStatus(lorebookNames, settings) {
    const statusMap = new Map();

    for (const name of lorebookNames) {
        statusMap.set(name, isLorebookVectorized(name, settings));
    }

    return statusMap;
}

/**
 * Get statistics for vectorized lorebook
 * @param {string} lorebookName - Name of the lorebook
 * @param {object} settings - VectHare settings
 * @returns {Promise<object|null>} Stats object or null if not vectorized
 */
export async function getLorebookVectorStats(lorebookName, settings) {
    const collectionId = buildLorebookCollectionId(lorebookName, 'global');
    const meta = getCollectionMeta(collectionId);

    if (!meta) {
        return null;
    }

    return {
        collectionId,
        sourceName: meta.sourceName,
        chunkCount: meta.chunkCount || 0,
        createdAt: meta.createdAt,
        enabled: isCollectionEnabled(collectionId, settings),
        strategy: meta.settings?.strategy || 'per_entry',
        scope: meta.scope || 'global',
    };
}

// ============================================================================
// WORLD INFO UI INTEGRATION
// ============================================================================

/**
 * Add vector status indicators to world info entries in the UI
 * This function can be called to enhance the WI editor UI
 *
 * @param {string} lorebookName - Name of the current lorebook
 * @param {object[]} entries - World info entries
 * @param {object} settings - VectHare settings
 * @returns {object[]} Enhanced entries with vector status
 */
export function enhanceWorldInfoEntriesUI(lorebookName, entries, settings) {
    const isVectorized = isLorebookVectorized(lorebookName, settings);

    if (!isVectorized) {
        return entries;
    }

    // Add vector status to each entry
    return entries.map(entry => ({
        ...entry,
        vectorized: true,
        vectorStatus: {
            isVectorized: true,
            canUseSemanticActivation: true,
            lorebookVectorized: isVectorized
        }
    }));
}

// ============================================================================
// EXPORT FOR ST INTEGRATION
// ============================================================================

/**
 * Initialize world info integration hooks
 * This should be called when VectHare loads
 */
export function initializeWorldInfoIntegration(settings) {
    // Make functions available globally for ST to call
    window.VectHare_WorldInfo = {
        getSemanticEntries: getSemanticWorldInfoEntries,
        isLorebookVectorized: isLorebookVectorized,
        getVectorizationStatus: getLorebooksVectorizationStatus,
        getVectorStats: getLorebookVectorStats,
        enhanceEntriesUI: enhanceWorldInfoEntriesUI
    };

    if (!settings || !event_types.WORLDINFO_SCAN_DONE) return false;
    const finishScan = async (activeEntries) => {
        if (!pendingChatId || pendingChatId !== getCurrentChatId()) return;
        pendingChatId = null;
        await applySemanticEntriesToPrompt(getContext().chat || [], settings, activeEntries);
    };
    eventSource.on(event_types.WORLDINFO_SCAN_DONE, async (scan) => {
        if (!scan?.state?.next) await finishScan(scan?.activated?.entries);
    });
    if (event_types.WORLDINFO_ENTRIES_LOADED) {
        // ST returns before the scan loop when it has no native lore entries.
        eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, async (entries) => {
            const lists = [entries.globalLore, entries.characterLore, entries.chatLore, entries.personaLore];
            if (lists.every(list => Array.isArray(list) && !list.length)) await finishScan([]);
        });
    }
    logger.debug('VectHare: World Info integration hooks initialized');
    return true;
}

// Only the generation interceptor arms a scan. ST also loads entries for
// chat preloading, dry runs and other extensions.
const worldInfoRun = retrievalRun('World Info retrieval');
let pendingChatId = null;
export function beginWorldInfoScan(type) {
    worldInfoRun.cancel();
    pendingChatId = type === 'quiet' ? null : getCurrentChatId();
}

/**
 * Query semantic WI entries and inject them into the prompt extension tag.
 * @param {object[]} chat Current chat messages
 * @param {object} settings VectHare settings
 */
export async function applySemanticEntriesToPrompt(chat, settings, activeEntries = []) {
    let inserted = [];
    const completed = await worldInfoRun.run(async (signal, current) => {
        inserted = await injectSemanticEntries(chat, settings && { ...settings, embedding_signal: signal }, activeEntries, current);
    });
    return completed ? inserted : [];
}

async function injectSemanticEntries(chat, settings, activeEntries, current) {
    try {
        // This event runs once per generation. Clear the prior generation's
        // value first so disabled activation and zero-hit searches cannot leak
        // stale lore into the next prompt.
        const position = settings?.position || 0;
        const depth = settings?.depth ?? 2;
        setExtensionPrompt(WORLD_INFO_PROMPT_TAG, '', position, depth, false);
        if (!settings || !settings.enabled_world_info) return [];

        const normalizedActiveEntries = normalizeActiveLorebookEntries(activeEntries);

        const recentMessages = chat
            .filter(m => !m.is_system && !m.is_hidden && !m.extra?.tool_invocations)
            .slice(-(settings.world_info_query_depth || 3))
            .map(m => (m.mes || '').toString());

        const entries = await getSemanticWorldInfoEntries(recentMessages, normalizedActiveEntries, settings);
        if (!current() || !entries || entries.length === 0) {
            return [];
        }

        // Build simple injection text from entries (preserve order by score)
        const text = entries.map(e => e.content || (Array.isArray(e.key) ? e.key.join(' ') : e.key || '')).join('\n\n');

        // Respect global RAG wrappers if configured
        const fullText = (settings.rag_context ? settings.rag_context + '\n\n' : '') + text;

        // Inject into ST extension prompt tag so generation will include it
        setExtensionPrompt(WORLD_INFO_PROMPT_TAG, fullText, position, depth, false);
        logger.debug(`VectHare: Injected ${entries.length} semantic WI entries into prompt`);
        return entries;
    } catch (err) {
        console.warn('VectHare: Failed to apply semantic WI to prompt', err.message || err);
        return [];
    }
}
