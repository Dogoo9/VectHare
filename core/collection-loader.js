/**
 * ============================================================================
 * VECTHARE COLLECTION LOADER
 * ============================================================================
 * Data access layer for managing vector collections and chunks
 *
 * @author Coneja Chibi
 * @version 2.3.0-alpha
 * ============================================================================
 */

import { extension_settings } from '../../../../extensions.js';
import { getContext } from '../../../../extensions.js';
import { characters, substituteParams, saveSettingsDebounced } from '../../../../../script.js';
import { getSavedHashes } from './core-vector-api.js';
import { getStringHash } from '../../../../utils.js';
import {
    isCollectionEnabled,
    deleteCollectionMeta,
    ensureCollectionMeta,
    getCollectionMeta,
    setCollectionMeta,
} from './collection-metadata.js';
import { purgeVectorIndex } from './core-vector-api.js';
// Import from collection-ids.js - single source of truth for collection ID operations
import {
    getChatUUID,
    buildChatCollectionId as getChatCollectionId,
    buildLegacyChatCollectionId as getLegacyChatCollectionId,
    parseCollectionId,
    parseRegistryKey,
    COLLECTION_PREFIXES,
} from './collection-ids.js';
import { pluginRequest } from '../backends/similharity-backend.js';
import { logger } from '../utils/logger.js';

// Plugin detection state
let pluginAvailable = null;
let lastProbe = 0;

/**
 * Gets or initializes the collection registry
 * @returns {string[]} Array of collection IDs
 */
export function getCollectionRegistry() {
    extension_settings.vecthare ??= {};
    if (!extension_settings.vecthare.vecthare_collection_registry) {
        extension_settings.vecthare.vecthare_collection_registry = [];
    }
    return extension_settings.vecthare.vecthare_collection_registry;
}

/** Resolve legacy aliases only when there is one matching physical namespace. */
function resolveRegistryAlias(collectionId, registry) {
    const parsed = parseRegistryKey(collectionId);
    if (parsed.backend) {
        const alternate = parsed.backend === 'standard' ? 'vectra' : parsed.backend === 'vectra' ? 'standard' : null;
        const alias = alternate && `${alternate}:${parsed.source}:${parsed.collectionId}`;
        return alias && registry.includes(alias) ? alias : collectionId;
    }

    const matches = new Set(registry.filter(key => {
        const candidate = parseRegistryKey(key);
        return candidate.backend && candidate.source
            && candidate.collectionId === parsed.collectionId
            && (!parsed.source || candidate.source === parsed.source);
    }));
    // Bare IDs cannot distinguish collections on different backends/providers.
    // Leave ambiguous aliases intact rather than choosing an arbitrary target.
    return matches.size === 1 ? [...matches][0] : collectionId;
}

/**
 * Registers a collection in the registry (idempotent)
 * @param {string} collectionId Collection identifier
 */
export function registerCollection(collectionId) {
    if (!collectionId) {
        console.warn('VectHare: Attempted to register null/undefined collectionId, skipping');
        return;
    }
    const registry = getCollectionRegistry();
    const registryKey = resolveRegistryAlias(collectionId, registry);
    if (!registry.includes(registryKey)) {
        registry.push(registryKey);
        logger.debug(`VectHare: Registered collection: ${registryKey}`);
        saveSettingsDebounced(); // Persist to disk!
    }
    // A newly discovered scoped key may resolve a previously bare registration.
    cleanupCollectionRegistry();
}

/**
 * Unregisters a collection from the registry
 * @param {string} collectionId Collection identifier (can be plain id or source:id format)
 */
export function unregisterCollection(collectionId) {
    const registry = getCollectionRegistry();
    const index = registry.indexOf(collectionId);
    if (index !== -1) {
        registry.splice(index, 1);
        const targets = extension_settings.vecthare.chatSyncTargets || {};
        for (const [chat, target] of Object.entries(targets)) {
            if (target === collectionId) delete targets[chat];
        }
        logger.debug(`VectHare: Unregistered collection: ${collectionId}`);
        saveSettingsDebounced(); // Persist to disk!
    } else {
        logger.debug(`VectHare: Collection not found in registry: ${collectionId}`);
    }
}

/**
 * COMPLETE collection deletion - removes from ALL THREE stores:
 * 1. Vector backend (actual embeddings)
 * 2. Registry (collection tracking)
 * 3. Metadata (display names, settings, chunk info)
 *
 * This is the ONE function that should be called to fully delete a collection.
 * All other delete functions are partial and will leave ghosts.
 *
 * @param {string} collectionId - Collection ID to delete
 * @param {object} settings - VectHare settings (for backend routing)
 * @param {string} [registryKey] - Optional registry key (source:id format) if different from collectionId
 * @returns {Promise<{success: boolean, errors: string[], vectorsDeleted: boolean, registryDeleted: boolean, metadataDeleted: boolean}>}
 */
export async function deleteCollection(collectionId, settings, registryKey = null) {
    const errors = [];
    let vectorsDeleted = false;
    let registryDeleted = false;
    let metadataDeleted = false;

    logger.debug(`VectHare: Deleting collection ${collectionId} (registry key: ${registryKey || collectionId})`);

    // Step 1: Delete vectors from backend (most important - actual data)
    try {
        const purged = await purgeVectorIndex(registryKey || collectionId, settings);
        if (!purged) throw new Error("Physical collection purge failed; metadata retained.");
        vectorsDeleted = true;
        logger.debug(`VectHare: ✓ Deleted vectors for ${collectionId}`);
    } catch (error) {
        errors.push(`Vectors: ${error.message}`);
        console.warn(`VectHare: ✗ Failed to delete vectors for ${collectionId}:`, error.message);
        // Continue anyway - registry/metadata cleanup is still valuable
    }

    if (!vectorsDeleted) return { success: false, errors, vectorsDeleted: false, registryDeleted: false, metadataDeleted: false };

    // Step 2: Unregister from registry (try both formats)
    try {
        const keyToUnregister = registryKey || collectionId;
        unregisterCollection(keyToUnregister);

        // Also try the other format if they differ
        if (registryKey && registryKey !== collectionId) {
            unregisterCollection(collectionId);
        }

        registryDeleted = true;
        logger.debug(`VectHare: ✓ Unregistered ${collectionId}`);
    } catch (error) {
        errors.push(`Registry: ${error.message}`);
        console.warn(`VectHare: ✗ Failed to unregister ${collectionId}:`, error.message);
    }

    // Step 3: Delete metadata
    try {
        deleteCollectionMeta(registryKey || collectionId);
        metadataDeleted = true;
        logger.debug(`VectHare: ✓ Deleted metadata for ${collectionId}`);
    } catch (error) {
        errors.push(`Metadata: ${error.message}`);
        console.warn(`VectHare: ✗ Failed to delete metadata for ${collectionId}:`, error.message);
    }

    const success = vectorsDeleted && registryDeleted && metadataDeleted;

    if (success) {
        logger.debug(`VectHare: ✓ Fully deleted collection ${collectionId}`);
    } else {
        // VEC-28: Warn about partial deletion to prevent zombie collections
        const warningMsg = `VectHare: ⚠️ PARTIAL DELETION of ${collectionId} - may create zombie collection. Errors: ${errors.join(', ')}`;
        console.error(warningMsg);
        // Only treat as critical failure if ALL steps failed
        if (!vectorsDeleted && !registryDeleted && !metadataDeleted) {
            throw new Error(`Complete deletion failure for ${collectionId}: ${errors.join(', ')}`);
        }
    }

    return {
        success,
        errors,
        vectorsDeleted,
        registryDeleted,
        metadataDeleted,
    };
}

/**
 * Clears the entire registry (useful for debugging/reset)
 */
export function clearCollectionRegistry() {
    extension_settings.vecthare.vecthare_collection_registry = [];
    logger.debug('VectHare: Cleared collection registry');
    saveSettingsDebounced(); // Persist to disk!
}

/**
 * Cleans up registry by removing null entries and duplicates
 */
export function cleanupCollectionRegistry() {
    const registry = getCollectionRegistry();
    const valid = registry.filter(id => typeof id === 'string' && id.length);
    const aliases = new Map();
    const full = new Set(valid);
    const add = (alias, key) => aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== key ? null : key);
    for (const key of full) {
        const { backend, source, collectionId } = parseRegistryKey(key);
        if (!backend) continue;
        const canonical = backend === 'vectra' && full.has('standard:' + key.slice(7)) ? 'standard:' + key.slice(7) : key;
        add(collectionId, canonical);
        add(source + ':' + collectionId, canonical);
        if (canonical !== key) aliases.set(key, canonical);
    }
    const cleaned = [...new Set(valid.map(id => aliases.get(id) || id))];
    const targets = extension_settings.vecthare.chatSyncTargets || {};
    for (const [chat, target] of Object.entries(targets)) {
        if (aliases.get(target)) targets[chat] = aliases.get(target);
    }
    extension_settings.vecthare.vecthare_collection_registry = cleaned;
    const removed = registry.length - cleaned.length;
    if (removed > 0) {
        logger.debug(`VectHare: Cleaned registry - removed ${removed} invalid/duplicate entries`);
        saveSettingsDebounced(); // Persist to disk!
    }
    return removed;
}

/**
 * Cleans up test collections from registry (visualizer/production tests)
 * Call this to remove ghost test entries that weren't properly cleaned up
 * @returns {number} Number of test entries removed
 */
export function cleanupTestCollections() {
    const registry = getCollectionRegistry();
    const testPatterns = [
        'vecthare_visualizer_test_',
        '__vecthare_test_',
        'vecthare_test_',
    ];

    const cleaned = registry.filter(id => {
        if (!id) return false;
        // Check if this is a test collection
        for (const pattern of testPatterns) {
            if (id.includes(pattern)) {
                logger.debug(`VectHare: Removing test collection from registry: ${id}`);
                return false;
            }
        }
        return true;
    });

    const removed = registry.length - cleaned.length;
    if (removed > 0) {
        extension_settings.vecthare.vecthare_collection_registry = cleaned;
        logger.debug(`VectHare: Cleaned ${removed} test collection entries from registry`);
        saveSettingsDebounced(); // Persist to disk!
    }
    return removed;
}

// parseCollectionId is now imported from collection-ids.js

/**
 * Gets display name for a collection
 * @param {string} collectionId Collection identifier
 * @param {object} metadata Parsed collection metadata
 * @returns {string} Human-readable name
 */
function getCollectionDisplayName(collectionId, metadata) {
    // Check for custom display name first
    const collectionMeta = getCollectionMeta(collectionId);
    if (collectionMeta.displayName) {
        return collectionMeta.displayName;
    }

    // Generate name based on type
    const context = getContext();

    switch (metadata.type) {
        case 'chat': {
            // Try to get chat name from ST
            const chatId = metadata.rawId;

            // Check if it's the current chat
            if (context.chatId === chatId && context.name2) {
                return `💬 Chat: ${context.name2}`;
            }

            // Try to find in characters list
            const character = characters.find(c => c.chat === chatId);
            if (character) {
                return `💬 Chat: ${character.name}`;
            }

              // Fallback: extract character name from rawId if it follows pattern: charName_uuid
            // Format: assistant_503c1099-b769-41e7-8e15-0d652cd6d1b4
            const underscoreIndex = chatId.lastIndexOf('_');
            if (underscoreIndex > 0) {
                // Extract everything before the last underscore (the character name)
                const charName = chatId.substring(0, underscoreIndex);
                return `💬 Chat: ${charName}`;
            }

            // Final fallback to just the ID
            return `💬 Chat #${chatId.substring(0, 8)}`;
        }

        case 'file':
            return `📄 File: ${metadata.rawId}`;

        case 'lorebook':
            return `📚 Lorebook: ${metadata.rawId}`;

        default:
            return collectionId;
    }
}

/**
 * Checks if VectHare server plugin is available
 * @returns {Promise<boolean>} True if plugin is available
 */
async function checkPluginAvailable() {
    if (pluginAvailable !== null && Date.now() - lastProbe < (pluginAvailable ? 60000 : 2000)) {
        return pluginAvailable;
    }

    try {
        const response = await pluginRequest('/health');

        if (response.ok) {
            const data = await response.json();
            pluginAvailable = data.status === 'ok';
            logger.debug(`VectHare: Plugin ${pluginAvailable ? 'detected' : 'not found'} (v${data.version || 'unknown'})`);
        } else {
            pluginAvailable = false;
        }
    } catch (error) {
        pluginAvailable = false;
    }

    lastProbe = Date.now();
    return pluginAvailable;
}

// Cache for plugin collection data
let pluginCollectionData = null;

/**
 * Discovers existing collections using server plugin (scans file system)
 * @param {object} settings VectHare settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
async function discoverViaPlugin(settings) {
    pluginCollectionData = null;
    try {
        logger.debug('🔍 VectHare: Requesting collection discovery from plugin...');

        // Plugin now scans ALL sources, not just the current one
        const response = await pluginRequest(`/collections`);

        if (!response.ok) {
            console.warn(`⚠️ VectHare: Plugin collections endpoint failed (status: ${response.status})`);
            logger.debug('   💡 Make sure the Similharity plugin is installed and running');
            return [];
        }

        const data = await response.json();

        if (data.success && Array.isArray(data.collections)) {
            logger.debug(`✅ VectHare: Plugin found ${data.collections.length} collections across all sources`);

            // Log the sources found
            const sourcesSummary = {};
            data.collections.forEach(c => {
                sourcesSummary[c.source] = (sourcesSummary[c.source] || 0) + 1;
            });
            logger.debug('   Sources:', Object.entries(sourcesSummary).map(([s, count]) => `${s}: ${count}`).join(', '));

            // Cache the plugin data (includes chunk counts, sources, AND backends)
            // Key format: "backend:source:collectionId" to handle same collection in multiple backends
            pluginCollectionData = {};
            const uniqueKeys = [];

            for (const collection of data.collections) {
                const backend = collection.backend || 'standard';
                // Shared tenants and separate indexes use different storage layouts.
                if (backend === 'qdrant' && !!collection.multitenancy !== !!settings.qdrant_multitenancy) continue;

                // Strip backend prefix from collection.id if it's already there
                // Some backends (like Qdrant) may return IDs with backend prefix
                let collectionId = collection.id;
                if (collectionId.startsWith(`${backend}:`)) {
                    collectionId = collectionId.substring(backend.length + 1);
                    logger.debug(`   🔧 Stripped backend prefix from collection ID: ${collection.id} → ${collectionId}`);
                }

                logger.debug(`   - ${backend}:${collection.source}:${collectionId} (${collection.chunkCount} chunks)`);

                const collectionData = {
                    chunkCount: collection.chunkCount,
                    source: collection.source,
                    backend: backend,
                    model: collection.model || '',  // Primary model path
                    models: collection.models || []  // All available models
                };

                // Cache by "backend:source:id" to uniquely identify each collection
                const cacheKey = `${backend}:${collection.source}:${collectionId}`;
                pluginCollectionData[cacheKey] = collectionData;
                uniqueKeys.push(cacheKey);

                // Also cache by sanitized version (for sanitized-name lookups)
                const sanitized = collectionId.replace(/[^a-zA-Z0-9_.-]/g, '_');
                if (sanitized !== collectionId) {
                    pluginCollectionData[`${backend}:${collection.source}:${sanitized}`] = collectionData;
                }
            }

            // A partial server scan (for example a disconnected Qdrant)
            // cannot establish deletion. Keep known namespaces and reconnect
            // choices. Merge once instead of cleaning the registry per row.
            const previous = getCollectionRegistry();
            const merged = new Set(previous);
            for (let i = 0; i < uniqueKeys.length; i++) {
                const key = uniqueKeys[i];
                const alias = key.startsWith('vectra:') ? 'standard:' + key.slice(7) : null;
                if (alias && merged.has(alias)) {
                    pluginCollectionData[alias] = pluginCollectionData[key];
                    uniqueKeys[i] = alias;
                }
                merged.add(uniqueKeys[i]);
            }
            if (merged.size !== previous.length) {
                extension_settings.vecthare.vecthare_collection_registry = [...merged];
                cleanupCollectionRegistry();
                saveSettingsDebounced();
            }

            return uniqueKeys;
        }
    } catch (error) {
        console.error('VectHare: Plugin discovery failed:', error);
    }

    return [];
}

/**
 * Probes a collection ID to check if it exists
 * @param {string} collectionId - Collection ID to probe
 * @param {object} settings - VectHare settings
 * @returns {Promise<{exists: boolean, count: number}>}
 */
async function probeCollection(collectionId, settings) {
    try {
        const hashes = await getSavedHashes(collectionId, settings);
        if (hashes && hashes.length > 0) {
            return { exists: true, count: hashes.length };
        }
    } catch (error) {
        // Collection doesn't exist or error - that's fine
    }
    return { exists: false, count: 0 };
}

/**
 * Discovers existing collections by probing the registry and known patterns
 * Without the plugin, we can't scan the filesystem directly, so we:
 * 1. Check all collections already in the registry (may have been created before)
 * 2. Probe for current chat's collection
 * 3. Probe for collections based on known character names
 *
 * @param {object} settings VectHare settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
async function discoverViaFallback(settings) {
    const context = getContext();
    const discovered = [];
    const probed = new Set();

    logger.debug('VectHare: Running fallback discovery (no plugin)...');

    // 1. Validate existing registry entries - remove stale ones
    const registry = getCollectionRegistry();
    const validRegistryEntries = [];

    for (const registryKey of [...registry]) {
        if (probed.has(registryKey)) continue;
        probed.add(registryKey);

        // Parse the registry key to get the actual collection ID
        const parsed = parseRegistryKey(registryKey);
        const collectionId = parsed.collectionId;

        const result = await probeCollection(registryKey, settings);
        if (result.exists) {
            validRegistryEntries.push(registryKey);
            if (!discovered.includes(registryKey)) {
                discovered.push(registryKey);
            }
            logger.debug(`VectHare: Verified registry entry: ${collectionId} (${result.count} chunks)`);
        } else {
            // Remove stale entry
            unregisterCollection(registryKey);
            logger.debug(`VectHare: Removed stale registry entry: ${registryKey}`);
        }
    }

    // 2. Probe for current chat's collection (both formats)
    if (context.chatId) {
        // New format: vecthare_chat_{charName}_{uuid}
        const newFormatId = getChatCollectionId();
        if (newFormatId && !probed.has(newFormatId)) {
            probed.add(newFormatId);
            const result = await probeCollection(newFormatId, settings);
            if (result.exists) {
                registerCollection(newFormatId);
                discovered.push(newFormatId);
                logger.debug(`VectHare: Discovered current chat collection: ${newFormatId} (${result.count} chunks)`);
            }
        }

        // Legacy format: vecthare_chat_{chatId}
        const legacyFormatId = getLegacyChatCollectionId(context.chatId);
        if (legacyFormatId && !probed.has(legacyFormatId)) {
            probed.add(legacyFormatId);
            const result = await probeCollection(legacyFormatId, settings);
            if (result.exists) {
                registerCollection(legacyFormatId);
                discovered.push(legacyFormatId);
                logger.debug(`VectHare: Discovered legacy chat collection: ${legacyFormatId} (${result.count} chunks)`);
            }
        }
    }

    // 3. Probe for character-based collections
    for (const char of characters) {
        if (!char.name) continue;

        const sanitizedName = char.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').substring(0, 30);

        // VectHare character collection format
        const charCollectionId = `${COLLECTION_PREFIXES.VECTHARE_CHARACTER}${sanitizedName}`;
        if (!probed.has(charCollectionId)) {
            probed.add(charCollectionId);
            const result = await probeCollection(charCollectionId, settings);
            if (result.exists) {
                registerCollection(charCollectionId);
                discovered.push(charCollectionId);
                logger.debug(`VectHare: Discovered character collection: ${charCollectionId} (${result.count} chunks)`);
            }
        }
    }

    // Note: Without filesystem access, we can't discover collections with unknown IDs
    // The registry is our primary source of truth for non-current-chat collections

    logger.debug(`VectHare: Fallback discovery complete. Found ${discovered.length} collections.`);
    return discovered;
}

/**
 * Discovers existing collections (uses plugin if available, fallback otherwise)
 * @param {object} settings VectHare settings
 * @returns {Promise<string[]>} Array of discovered collection IDs
 */
export async function discoverExistingCollections(settings) {
    const hasPlugin = await checkPluginAvailable();

    if (hasPlugin) {
        logger.debug('VectHare: Using plugin for collection discovery');
        return await discoverViaPlugin(settings);
    } else {
        logger.debug('VectHare: Plugin not available, using fallback discovery');
        return await discoverViaFallback(settings);
    }
}

/** Reconnect the selected physical collection, leaving its peers untouched. */
export function chatSyncTarget(id) {
    const target = extension_settings.vecthare?.chatSyncTargets?.[id];
    return target && getCollectionRegistry().includes(target) ? target : id;
}

export function rememberChatSyncTarget(id, match) {
    if (!id || !match?.registryKey || !getCollectionRegistry().includes(match.registryKey)) {
        const t = getContext()?.t ?? String.raw;
        throw new Error(t`Chat collection is no longer available.`);
    }
    const { registryKey, collectionId, backend, source, model } = match;
    const existing = getCollectionMeta(registryKey);
    const locator = !existing.storageLocator && model != null && source && backend
        ? { storageLocator: { backend, source, model, collectionId } } : {};
    setCollectionMeta(registryKey, { ...locator, enabled: true, autoSync: true });
    const targets = extension_settings.vecthare.chatSyncTargets ??= {};
    targets[id] = registryKey;
    saveSettingsDebounced();
}

/**
 * SINGLE SOURCE OF TRUTH: Check if a specific chat has vectors
 * This runs discovery if needed and checks all possible locations
 * @param {object} settings VectHare settings
 * @param {string} [overrideChatId] Optional chat ID override
 * @param {string} [overrideUUID] Optional UUID override
 * @returns {Promise<{hasVectors: boolean, collectionId: string|null, chunkCount: number}>}
 */
export async function doesChatHaveVectors(settings, overrideChatId, overrideUUID) {
    // Capture identity before discovery. A character name can match a different RP branch.
    const uuid = overrideUUID || getChatUUID();
    const chatId = overrideChatId || getContext().chatId;
    const newFormatId = getChatCollectionId(uuid);
    const legacyFormatId = getLegacyChatCollectionId(chatId);
    await discoverExistingCollections(settings);
    const matchingCollections = [];
    for (const registryKey of getCollectionRegistry()) {
        const { collectionId, source, backend } = parseRegistryKey(registryKey);
        const sameUUID = uuid && collectionId.startsWith(COLLECTION_PREFIXES.VECTHARE_CHAT) && collectionId.endsWith('_' + uuid);
        if (!sameUUID && collectionId !== newFormatId && collectionId !== legacyFormatId) continue;
        const cache = pluginAvailable && pluginCollectionData?.[registryKey];
        let chunkCount = cache?.chunkCount;
        if (!Number.isSafeInteger(chunkCount)) {
            try {
                chunkCount = (await getSavedHashes(registryKey, settings)).length;
            } catch {
                chunkCount = null;
            }
        }
        matchingCollections.push({
            collectionId, registryKey, chunkCount, model: cache?.model,
            source: source || cache?.source || settings.source,
            backend: backend || cache?.backend || settings.vector_backend || 'standard',
        });
    }
    if (matchingCollections.length) {
        const selected = chatSyncTarget(newFormatId);
        matchingCollections.sort((a, b) => Number(b.registryKey === selected) - Number(a.registryKey === selected)
            || (b.chunkCount ?? -1) - (a.chunkCount ?? -1));
        return { hasVectors: true, ...matchingCollections[0], allMatches: matchingCollections };
    }

    for (const id of [newFormatId, legacyFormatId].filter(Boolean)) {
        try {
            const hashes = await getSavedHashes(id, settings);
            if (hashes && hashes.length > 0) {
                // Found vectors! Register it now
                registerCollection(id);
                logger.debug(`VectHare: Found ${hashes.length} vectors via direct query, registered ${id}`);
                const match = {
                    collectionId: id, registryKey: id, chunkCount: hashes.length,
                    source: settings.source, backend: settings.vector_backend || 'standard',
                };
                return { hasVectors: true, ...match, allMatches: [match] };
            }
        } catch (e) {
            // Query failed, continue to next format
        }
    }

    logger.debug('VectHare: No vectors found for current chat');
    return { hasVectors: false, collectionId: null, registryKey: null, chunkCount: 0, allMatches: [] };
}

/**
 * Loads all collections with metadata
 * @param {object} settings VectHare settings
 * @param {boolean} autoDiscover If true, attempts to discover unregistered collections
 * @returns {Promise<object[]>} Array of collection objects
 */
export async function loadAllCollections(settings, autoDiscover = true) {
    logger.debug('🐰 VectHare: Loading all collections for Database Browser...');

    // Clean up registry first (remove nulls and duplicates)
    cleanupCollectionRegistry();

    // Auto-discover existing collections on first load
    if (autoDiscover) {
        await discoverExistingCollections(settings);
    }

    const registry = getCollectionRegistry();
    logger.debug(`VectHare: Registry contains ${registry.length} collection(s):`, registry);

    const collections = [];
    const hasPlugin = pluginAvailable === true;

    for (const registryKey of registry) {
        try {
            // Use unified registry key parser from collection-ids.js
            const parsedKey = parseRegistryKey(registryKey);
            const collectionId = parsedKey.collectionId;
            const registrySource = parsedKey.source;
            const registryBackend = parsedKey.backend;

            logger.debug(`VectHare: Loading collection: ${collectionId} (backend: ${registryBackend || 'unknown'}, source: ${registrySource || 'unknown'})`);

            // First check stored metadata for user-defined contentType (authoritative source)
            const storedMeta = getCollectionMeta(registryKey) || getCollectionMeta(collectionId);
            const parsedMeta = parseCollectionId(collectionId);

            // Use stored contentType if available, otherwise fall back to parsed
            const metadata = {
                type: storedMeta.contentType || parsedMeta.type,
                scope: storedMeta.scope || parsedMeta.scope,
                rawId: parsedMeta.rawId,
            };
            logger.debug(`VectHare:   Type: ${metadata.type}, Scope: ${metadata.scope}${storedMeta.contentType ? ' (from stored meta)' : ' (parsed from ID)'}`);

            let chunkCount = 0;
            let hashes = [];
            let source = registrySource || 'unknown';
            let backend = registryBackend || 'standard';
            let model = '';
            let models = [];

            // If plugin is available, use chunk count, source, and backend from plugin cache
            // Cache key is "backend:source:collectionId"
            const cacheKey = registryKey;
            if (hasPlugin && pluginCollectionData && pluginCollectionData[cacheKey]) {
                logger.debug(`VectHare:   Using plugin mode - getting data from cache`);
                const cacheData = pluginCollectionData[cacheKey];
                source = cacheData.source;
                backend = cacheData.backend;
                models = cacheData.models || [];

                // Check if user has a preferred model saved
                const collectionMeta = getCollectionMeta(registryKey);
                const preferredModel = collectionMeta?.storageLocator?.model ?? collectionMeta?.preferredModel;

                if (preferredModel !== undefined && models.some(m => m.path === preferredModel)) {
                    // User has a valid preferred model
                    model = preferredModel;
                    const modelInfo = models.find(m => m.path === preferredModel);
                    chunkCount = modelInfo?.chunkCount || 0;
                    logger.debug(`VectHare:   Using user's preferred model: ${model}`);
                } else {
                    // Use plugin's default (most chunks)
                    model = cacheData.model || '';
                    chunkCount = cacheData.chunkCount || 0;
                }

                logger.debug(`VectHare:   Plugin reported ${chunkCount} chunks (backend: ${backend}, source: ${source}, models: ${models.length})`);
            } else {
                // Fallback mode: we don't know which backend the collection was created with
                // Try 'standard' first (most common), only try configured backend if standard fails
                logger.debug(`VectHare:   Using fallback mode - trying standard backend first`);
                const standardSettings = { ...settings, vector_backend: 'standard' };
                try {
                    hashes = await getSavedHashes(registryKey, { ...standardSettings, source: registrySource || settings.source });
                    chunkCount = hashes?.length || 0;
                    logger.debug(`VectHare:   Found ${chunkCount} hashes via standard backend`);
                } catch (standardError) {
                    // Standard failed, try the configured backend if different
                    if (settings.vector_backend && settings.vector_backend !== 'standard') {
                        logger.debug(`VectHare:   Standard backend failed, trying ${settings.vector_backend}`);
                        try {
                            hashes = await getSavedHashes(registryKey, settings);
                            chunkCount = hashes?.length || 0;
                            logger.debug(`VectHare:   Found ${chunkCount} hashes via ${settings.vector_backend}`);
                        } catch (altError) {
                            console.warn(`VectHare:   Both backends failed for ${collectionId}`);
                            chunkCount = 0;
                        }
                    } else {
                        console.warn(`VectHare:   Standard backend failed for ${collectionId}`);
                        chunkCount = 0;
                    }
                }
            }

            // Skip empty collections (no point showing them)
            if (chunkCount === 0) {
                logger.debug(`⚠️ VectHare: Skipping empty collection "${collectionId}" (0 chunks)`);
                logger.debug(`   💡 This collection exists but has no vectorized data`);
                logger.debug(`   💡 To see it in Database Browser, you need to vectorize some content first`);
                continue;
            }

            const displayName = getCollectionDisplayName(collectionId, metadata);
            logger.debug(`VectHare:   Display name: ${displayName}`);

            // Use registryKey (source:id) for internal tracking to keep collections unique
            const enabled = isCollectionEnabled(registryKey);
            ensureCollectionMeta(registryKey, { scope: metadata.scope });
            if (!getCollectionMeta(registryKey).storageLocator) {
                setCollectionMeta(registryKey, { storageLocator: { backend, source, model, collectionId } });
            }

            collections.push({
                id: collectionId,           // Original collection ID (for API calls)
                registryKey: registryKey,   // Full key with source (for internal tracking)
                name: displayName,
                type: metadata.type,
                scope: metadata.scope,
                chunkCount: chunkCount,
                enabled: enabled,
                hashes: hashes,
                rawId: metadata.rawId,
                source: source,
                backend: backend,
                model: model,               // Primary model path for vectra lookups
                models: models              // All available models [{name, path, chunkCount}]
            });
            logger.debug(`VectHare:   ✓ Added to collections list`);
        } catch (error) {
            console.error(`VectHare: Failed to load collection ${registryKey}`, error);
            console.error(`VectHare:   Error details:`, error.message);
            console.error(`VectHare:   Stack:`, error.stack);
            // Continue loading other collections
        }
    }

    logger.debug(`\n✅ VectHare: Loaded ${collections.length} non-empty collections for Database Browser`);
    if (collections.length === 0 && registry.length > 0) {
        logger.debug(`⚠️ VectHare: ${registry.length} collections in registry but all are empty!`);
        logger.debug(`   💡 Collections need to have vectorized chunks to appear in Database Browser`);
        logger.debug(`   💡 Try vectorizing your chat or content first`);
    } else if (collections.length === 0 && registry.length === 0) {
        logger.debug(`ℹ️ VectHare: No collections registered yet`);
        logger.debug(`   💡 Collections are created when you vectorize chat messages or documents`);
    }

    return collections;
}

// Re-export from collection-metadata.js for backwards compatibility
export { setCollectionEnabled, isCollectionEnabled } from './collection-metadata.js';

/**
 * Loads chunks for a specific collection
 * @param {string} collectionId Collection identifier
 * @param {object} settings VectHare settings
 * @returns {Promise<object[]>} Array of chunk objects
 */
export async function loadCollectionChunks(collectionId, settings) {
    const context = getContext();
    const result = await getSavedHashes(collectionId, settings, true); // includeMetadata = true

    logger.debug(`VectHare: loadCollectionChunks result type:`, Array.isArray(result) ? 'array' : 'object');
    if (!Array.isArray(result)) {
        logger.debug(`VectHare: result.metadata length:`, result.metadata?.length);
        if (result.metadata?.length > 0) {
            logger.debug(`VectHare: First item metadata:`, result.metadata[0]);
        }
    }

    // Handle both old format (array) and new format (object with hashes + metadata)
    const hashes = Array.isArray(result) ? result : result.hashes;
    const metadataArray = result.metadata || [];

    if (hashes.length === 0) {
        return [];
    }

    const chunks = [];
    const collectionMetadata = parseCollectionId(collectionId);

    // For chat collections, we can get text from chat messages
    if (collectionMetadata.type === 'chat' && context.chatId === collectionMetadata.rawId) {
        const chat = context.chat;

        for (let i = 0; i < hashes.length; i++) {
            const hash = hashes[i];
            const dbMetadata = metadataArray[i] || {};

            // Find message by hash
            const message = chat.find(msg => {
                if (!msg.mes || msg.is_system) return false;
                const msgText = substituteParams(msg.mes);
                return getStringHash(msgText) === hash;
            });

            if (message) {
                chunks.push({
                    text: substituteParams(message.mes),
                    hash: hash,
                    index: chat.indexOf(message),
                    metadata: {
                        messageId: chat.indexOf(message),
                        source: 'chat',
                        // Include keywords and other metadata from DB
                        keywords: dbMetadata.keywords || [],
                        ...dbMetadata
                    }
                });
            }
        }
    } else {
        // For other collection types or inactive chats, text is stored in the vector backend
        // and retrieved via the chunks visualizer's query functionality
        console.warn(`VectHare: Cannot load chunk text for non-active collection: ${collectionId}`);

        // Return minimal data with metadata
        for (let i = 0; i < hashes.length; i++) {
            const hash = hashes[i];
            const dbMetadata = metadataArray[i] || {};

            chunks.push({
                text: dbMetadata.text || '(Text not available - collection not active)',
                hash: hash,
                index: -1,
                metadata: {
                    source: collectionMetadata.type,
                    keywords: dbMetadata.keywords || [],
                    ...dbMetadata
                }
            });
        }
    }

    logger.debug(`VectHare: Loaded ${chunks.length} chunks for ${collectionId}`);
    return chunks;
}

// Re-export chunk metadata functions from collection-metadata.js for backwards compatibility
export { getChunkMetadata, saveChunkMetadata, deleteChunkMetadata } from './collection-metadata.js';
