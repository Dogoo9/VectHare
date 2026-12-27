/**
 * ============================================================================
 * VECTHARE - ADVANCED RAG SYSTEM
 * ============================================================================
 * Entry point - lean and clean
 * All logic is in separate modules - see project guidelines
 *
 * @author Coneja Chibi
 * @version 2.3.0-alpha
 * ============================================================================
 */

import {
    eventSource,
    event_types,
} from '../../../../script.js';
import {
    ModuleWorkerWrapper,
    extension_settings,
} from '../../../extensions.js';
import { debounce } from '../../../utils.js';
import { debounce_timeout } from '../../../constants.js';

// VectHare modules - Core
import { invalidateChat, synchronizeChat, rearrangeChat, vectorizeAll } from './core/chat-vectorization.js';
import { purgeDeletedChatCollections, tagOpenChatCollections } from './core/chat-cleanup.js';
import { embeddingBatchSize } from './core/core-vector-api.js';
import { openSummaryIndex } from './core/summary-index.js';
import { accountsEnabled, currentUser } from '../../../user.js';
import { configureLexicalAccount, purgeAllLexicalIndexes } from './core/lexical-index.js';
import { defaultSettings } from './core/default-settings.js';
import { migrateOldEnabledKeys } from './core/collection-metadata.js';
import { clearCollectionRegistry, discoverExistingCollections } from './core/collection-loader.js';
import AsyncUtils from './utils/async-utils.js';

// VectHare modules - UI
import { renderSettings, refreshAutoSyncCheckbox } from './ui/ui-manager.js';
import { openDiagnosticsModal } from './ui/diagnostics-modal.js';
import { loadWebLlmModels, updateWebLlmStatus } from './ui/webllm-ui.js';
import { initializeVisualizer } from './ui/chunk-visualizer.js';
import { initializeDatabaseBrowser } from './ui/database-browser.js';
import { initializeSceneMarkers, setSceneSettings } from './ui/scene-markers.js';
import { initializeWorldInfoIntegration, beginWorldInfoScan } from './core/world-info-integration.js';
import { pluginRequest } from './backends/similharity-backend.js';
import { getBackend, REMOVED_BACKENDS } from './backends/backend-manager.js';
import { configureLogger, logger } from './utils/logger.js';

// VectHare modules - Cotton-Tales Integration
import './core/emotion-classifier.js';
// Runtime settings (merged with saved settings)
configureLexicalAccount(() => accountsEnabled ? currentUser?.handle ?? null : '');
const settings = structuredClone(defaultSettings);
let worldInfoHookAvailable = false;

// Module worker for automatic syncing
const moduleWorker = new ModuleWorkerWrapper(async () => {
    try {
        await synchronizeChat(settings, getBatchSize(), false, settings.chat_recall_enabled === true);
    } catch (error) {
        console.warn('VectHare: Chat synchronization paused', error.message);
    }
});

// Batch size based on provider
const getBatchSize = () => embeddingBatchSize(settings, 16);

// Chat event handler (debounced)
const onChatEvent = debounce(async () => await moduleWorker.update(), debounce_timeout.relaxed);

/**
 * Generation interceptor - searches and injects relevant messages
 */
async function vecthare_rearrangeChat(chat, _contextSize, _abort, type) {
    beginWorldInfoScan('quiet');
    await rearrangeChat(chat, settings, type, worldInfoHookAvailable, {
        onCurrent: worldInfoHookAvailable ? beginWorldInfoScan : undefined,
    });
}

// Export to window for ST to call
window['vecthare_rearrangeChat'] = vecthare_rearrangeChat;

/**
 * Action: Vectorize all messages in current chat
 */
async function onVectorizeAllClick() {
    await vectorizeAll(settings, getBatchSize());
}

/**
 * Action: Full purge - wipes ALL vector data and settings
 */
async function onPurgeClick() {
    const confirmed = confirm(
        'WARNING: This will delete ALL vector data and reset VectHare settings.\n\n' +
        'This cannot be undone. Continue?'
    );

    if (!confirmed) {
        toastr.info('Purge cancelled');
        return;
    }

    try {
        const { saveSettingsDebounced } = await import('../../../../script.js');

        beginWorldInfoScan('quiet');
        invalidateChat(settings);
        // 1. Delete entire vectors folder (requires the Similharity plugin)
        const response = await pluginRequest('/purge-all', { method: 'POST' });
        if (!response.ok) {
            throw new Error(`Server returned ${response.status} ${response.statusText}. Is the Similharity plugin installed?`);
        }

        // 2. Reset settings in place. Other modules hold a reference to the
        // runtime `settings` object and write it back on every UI change, so
        // clearing only extension_settings would be silently undone.
        for (const key in extension_settings.vecthare) {
            if (key !== 'enabled') {
                delete extension_settings.vecthare[key];
            }
        }
        for (const key of Object.keys(settings)) delete settings[key];
        Object.assign(settings, structuredClone(defaultSettings));
        Object.assign(extension_settings.vecthare, structuredClone(defaultSettings));
        clearCollectionRegistry();
        purgeAllLexicalIndexes();

        // 3. Save settings
        saveSettingsDebounced();

        toastr.success('All vector data purged. Reload the page to refresh the settings panel.', 'Purge Complete');

    } catch (error) {
        console.error('VectHare: Purge failed:', error);
        toastr.error('Purge failed: ' + error.message);
    }
}

/**
 * Action: Run diagnostics - opens the diagnostics modal
 */
function onRunDiagnosticsClick() {
    openDiagnosticsModal();
}

/**
 * Initialize VectHare extension
 */
jQuery(async () => {
    logger.debug('VectHare: Initializing...');

    // Load saved settings
    if (!extension_settings.vecthare) {
        extension_settings.vecthare = structuredClone(defaultSettings);
    }

    // Merge saved settings with defaults
    Object.assign(settings, {
        ...structuredClone(defaultSettings),
        ...extension_settings.vecthare,
        // Older installations stored the output limit only under "insert".
        top_k: extension_settings.vecthare.top_k ?? extension_settings.vecthare.insert ?? defaultSettings.top_k,
        temporal_decay: {
            ...defaultSettings.temporal_decay,
            ...extension_settings.vecthare.temporal_decay
        },
        collections: {
            ...defaultSettings.collections,
            ...extension_settings.vecthare.collections
        }
    });

    configureLogger({ level: settings.log_level, content: settings.log_content === true });

    if (REMOVED_BACKENDS.includes(settings.vector_backend)) {
        toastr.warning(`The ${settings.vector_backend} backend was removed. VectHare is using Standard storage instead.`, 'VectHare');
        settings.vector_backend = 'standard';
        extension_settings.vecthare.vector_backend = 'standard';
    }

    // Migrate old scattered enabled keys to new collections structure
    const migrationResult = migrateOldEnabledKeys();
    if (migrationResult.migrated > 0) {
        logger.debug(`VectHare: Migrated ${migrationResult.migrated} old collection enabled keys`);
    }

    // Optional, runtime-only bridge. Consumers never receive settings or credentials.
    window.VectHareSummaryIndex = { open: bankKey => openSummaryIndex(settings, bankKey) };

    // Render UI
    renderSettings('extensions_settings2', settings, {
        onVectorizeAll: onVectorizeAllClick,
        onSyncTargetChanged: () => {
            beginWorldInfoScan('quiet');
            invalidateChat(settings);
            onChatEvent();
        },
        onRecallChanged: enabled => {
            beginWorldInfoScan('quiet');
            invalidateChat(settings);
            if (enabled) onChatEvent();
        },
        onPurge: onPurgeClick,
        onRunDiagnostics: onRunDiagnosticsClick
    });

    // Initialize auto-sync checkbox state for current chat (if any)
    refreshAutoSyncCheckbox(settings);

    // Initialize visualizer
    initializeVisualizer();

    // Initialize database browser
    initializeDatabaseBrowser(settings);

    // Initialize scene markers on chat messages (settings needed for DB operations)
    setSceneSettings(settings);
    initializeSceneMarkers();

    // Initialize world info integration hooks
    worldInfoHookAvailable = initializeWorldInfoIntegration(settings);

    // VEC-34: Discover existing collections with retry mechanism
    // Uses exponential backoff to handle temporary backend unavailability
    (async () => {
        try {
            const collections = await AsyncUtils.retry(
                async () => {
                    if (settings.vector_backend === 'qdrant') await getBackend(settings);
                    return discoverExistingCollections(settings);
                },
                {
                    maxAttempts: 3,
                    delay: 2000,
                    maxDelay: 10000,
                    backoffFactor: 2,
                    onRetry: (attempt, error) => {
                        console.warn(`VectHare: Collection discovery attempt ${attempt} failed: ${error.message}. Retrying...`);
                    }
                }
            );
            if (collections.length > 0) {
                logger.debug(`VectHare: Discovered ${collections.length} existing collections`);
            }
        } catch (err) {
            console.error('VectHare: Collection discovery failed after retries:', err.message);
            toastr.warning(
                'Could not discover existing collections. Open Database Browser to refresh manually.',
                'VectHare: Collection Discovery Failed',
                { timeOut: 10000 }
            );
        }
    })();

    // Register event handlers
    const resetChat = () => {
        beginWorldInfoScan('quiet');
        invalidateChat(settings);
    };
    const historyChanged = () => {
        resetChat();
        onChatEvent();
    };
    eventSource.on(event_types.MESSAGE_DELETED, historyChanged);
    eventSource.on(event_types.MESSAGE_EDITED, historyChanged);
    // Run vector sync tasks on message events
    // Semantic WI injection runs after SillyTavern's keyword scan, below.
    eventSource.on(event_types.MESSAGE_SENT, onChatEvent);
    eventSource.on(event_types.MESSAGE_RECEIVED, onChatEvent);
    eventSource.on(event_types.MESSAGE_SWIPED, historyChanged);
    // When a chat is deleted, remove the collections that were built from it
    const onChatDeleted = async (chatId) => {
        if (!chatId) return;
        try {
            const deleted = await purgeDeletedChatCollections(chatId, settings);
            if (deleted.length > 0) {
                logger.info(`VectHare: Removed ${deleted.length} collection(s) for deleted chat: ${chatId}`);
            }
        } catch (error) {
            console.warn(`VectHare: Failed to purge vectors for deleted chat ${chatId}:`, error);
        }
    };
    eventSource.on(event_types.CHAT_DELETED, onChatDeleted);
    eventSource.on(event_types.GROUP_CHAT_DELETED, onChatDeleted);

    // When WebLLM extension is loaded, refresh the model list
    eventSource.on(event_types.EXTENSION_SETTINGS_LOADED, async (manifest) => {
        if (settings.source === 'webllm' && manifest?.display_name === 'WebLLM') {
            logger.debug('VectHare: WebLLM extension loaded, refreshing models...');
            updateWebLlmStatus();
            await loadWebLlmModels(settings);
        }
    });

    // When chat changes, refresh UI state to match settings
    eventSource.on(event_types.CHAT_CHANGED, () => {
        resetChat();
        logger.debug('VectHare: Chat changed, refreshing UI state');
        refreshAutoSyncCheckbox(settings);
        tagOpenChatCollections();
        if (settings.chat_recall_enabled) onChatEvent();
    });

    logger.info('Initialized successfully');
});
