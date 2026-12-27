/**
 * ============================================================================
 * VECTHARE SEARCH DEBUG MODAL
 * ============================================================================
 * Shows detailed breakdown of the last RAG query pipeline:
 * - Query text used
 * - Initial vector search results
 * - Temporal decay effects
 * - Condition filtering
 * - Final injection results
 *
 * @author Coneja Chibi
 * @version 2.2.0-alpha
 * ============================================================================
 */

// ============================================================================
// STATE
// ============================================================================

import { bindModal } from './navigation.js';
import { logger } from '../utils/logger.js';
import { escapeHtml } from '../utils/html.js';

let lastDebugData = null;
let displayedHistory = [];
let displayedDebug = null;
let releaseFocus;
let opener;

export function clearSearchDebug() {
    lastDebugData = null;
    queryHistory.length = 0;
    if (displayedDebug) closeSearchDebugModal();
}

const queryHistory = []; // Store last N queries
const MAX_QUERY_HISTORY = 13;

// ============================================================================
// DATA STRUCTURE
// ============================================================================

/**
 * Structure for debug data - populated during RAG pipeline
 * @typedef {Object} SearchDebugData
 * @property {string} query - The query text used
 * @property {number} timestamp - When the search was performed
 * @property {string} collectionId - Collection that was searched
 * @property {Object} settings - Settings used for the search
 * @property {Object} stages - Data from each pipeline stage
 * @property {Array} stages.initial - Chunks from initial vector query
 * @property {Array} stages.afterDecay - Chunks after temporal decay
 * @property {Array} stages.afterConditions - Chunks after condition filtering
 * @property {Array} stages.injected - Chunks that were actually injected
 * @property {Object} stats - Summary statistics
 */

/**
 * Creates empty debug data structure with full tracing support
 * @returns {SearchDebugData}
 */
export function createDebugData() {
    return {
        query: '',
        timestamp: Date.now(),
        collectionId: null,
        collectionsQueried: [],
        collectionDecisions: [],
        exclusions: [],
        settings: {},
        stages: {
            initial: [],
            afterThreshold: [],
            afterDecay: [],
            afterConditions: [],
            injected: []
        },
        // Detailed trace log - every operation recorded
        trace: [],
        // Per-chunk tracking - what happened to each chunk
        chunkFates: {},
        stats: {
            totalInCollection: 0,
            retrievedFromVector: 0,
            passedThreshold: 0,
            afterDecay: 0,
            afterConditions: 0,
            actuallyInjected: 0,
            skippedDuplicates: 0,
            tokensBudget: 0,
            tokensUsed: 0
        }
    };
}

/**
 * Adds a trace entry to debug data
 * @param {SearchDebugData} debugData
 * @param {string} stage - Pipeline stage name
 * @param {string} action - What happened
 * @param {Object} details - Additional details
 */
export function addTrace(debugData, stage, action, details = {}) {
    if (!debugData.trace) debugData.trace = [];
    debugData.trace.push({
        time: Date.now(),
        stage,
        action,
        ...details
    });
}

/**
 * Records the fate of a specific chunk
 * @param {SearchDebugData} debugData
 * @param {string} hash - Chunk hash
 * @param {string} stage - Where it was dropped/passed
 * @param {string} fate - 'passed' | 'dropped'
 * @param {string} reason - Why it was dropped (if dropped)
 * @param {Object} data - Additional data (scores, etc)
 */
export function recordChunkFate(debugData, hash, stage, fate, reason = null, data = {}) {
    if (!debugData.chunkFates) debugData.chunkFates = {};
    if (!debugData.chunkFates[hash]) {
        debugData.chunkFates[hash] = {
            hash,
            stages: [],
            finalFate: null,
            finalReason: null
        };
    }

    debugData.chunkFates[hash].stages.push({
        stage,
        fate,
        reason,
        ...data
    });

    // Update final fate if dropped
    if (fate === 'dropped') {
        debugData.chunkFates[hash].finalFate = 'dropped';
        debugData.chunkFates[hash].finalReason = reason;
        debugData.chunkFates[hash].droppedAt = stage;
    } else if (fate === 'injected') {
        debugData.chunkFates[hash].finalFate = 'injected';
    }
}

/**
 * Stores debug data for the last search
 * @param {SearchDebugData} data
 */
export function setLastSearchDebug(data) {
    lastDebugData = data;

    // Add to history (most recent first)
    queryHistory.unshift(data);

    // Keep only last N queries
    if (queryHistory.length > MAX_QUERY_HISTORY) {
        queryHistory.pop();
    }

    logger.debug('Stored authoritative search debug trace', {
        stages: {
            initial: data.stages.initial.length,
            afterDecay: data.stages.afterDecay.length,
            afterConditions: data.stages.afterConditions.length,
            injected: data.stages.injected.length
        },
        historyCount: queryHistory.length
    });
}

// ============================================================================
// MODAL UI
// ============================================================================

/**
 * Opens the search debug modal
 */
export function openSearchDebugModal() {
    if (!lastDebugData) {
        toastr.info('No search has been performed yet. Send a message to trigger a RAG query.', 'VectHare');
        return;
    }

    // Remove existing modal
    $('#vecthare_search_debug_modal').remove();

    opener = document.activeElement;
    displayedHistory = queryHistory.slice();
    displayedDebug = lastDebugData;
    const html = createModalHtml(displayedDebug);
    $('body').append(html);

    bindEvents();
    $('#vecthare_search_debug_modal').fadeIn(120);
    releaseFocus = bindModal(document.getElementById('vecthare_search_debug_modal'), closeSearchDebugModal, opener);
}

/**
 * Closes the search debug modal
 */
export function closeSearchDebugModal() {
    $('#vecthare_search_debug_modal').remove();
    displayedHistory = [];
    displayedDebug = null;
    releaseFocus?.();
    releaseFocus = opener = null;
}

/**
 * Creates the modal HTML
 * @param {SearchDebugData} data
 * @param {number} historyIndex - Which history entry to show (0 = most recent)
 * @returns {string}
 */
function createModalHtml(data, historyIndex = 0) {
    const timeAgo = getTimeAgo(data.timestamp);
    const queryPreview = data.query.length > 100
        ? data.query.substring(0, 100) + '...'
        : data.query;

    // Build history tabs
    const historyTabs = displayedHistory.length > 1 ? `
        <div class="vecthare-debug-history-tabs">
            ${displayedHistory.map((q, idx) => {
                const isActive = idx === historyIndex;
                const injectedCount = q.stages.injected?.length || 0;
                const statusClass = injectedCount > 0 ? 'tab-success' : 'tab-empty';
                return `
                    <button class="vecthare-debug-history-tab ${isActive ? 'active' : ''} ${statusClass}"
                            data-history-index="${idx}"
                            title="${escapeHtml(q.query.substring(0, 100))}">
                        <span class="tab-num">#${idx + 1}</span>
                        <span class="tab-injected">${injectedCount}</span>
                    </button>
                `;
            }).join('')}
        </div>
    ` : '';

    return `
        <div id="vecthare_search_debug_modal" role="dialog" aria-modal="true" aria-labelledby="vecthare_search_debug_title" class="vecthare-modal" style="display: none;">
            <div class="vecthare-modal-overlay"></div>
            <div class="vecthare-modal-content vecthare-search-debug-content">
                <!-- Header -->
                <div class="vecthare-modal-header">
                    <h3 id="vecthare_search_debug_title"><i class="fa-solid fa-bug"></i> <span data-i18n="Search Debug">Search Debug</span></h3>
                    <button class="vecthare-debug-copy-btn" id="vecthare_copy_diagnostic" title="Copy diagnostic dump">
                        <i class="fa-solid fa-copy"></i> Copy Debug
                    </button>
                    <button class="vecthare-modal-close" id="vecthare_search_debug_close" data-vecthare-close aria-label="Close" data-i18n="[aria-label]Close">✕</button>
                </div>

                <!-- History Tabs -->
                ${historyTabs}

                <!-- Body -->
                <div class="vecthare-modal-body vecthare-search-debug-body">

                    <!-- Query Info Card (Clickable to expand) -->
                    <div class="vecthare-debug-card vecthare-debug-query-card" id="vecthare_query_card">
                        <div class="vecthare-debug-card-header vecthare-debug-clickable" id="vecthare_query_header">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <span>Query</span>
                            <span class="vecthare-debug-timestamp">${timeAgo}</span>
                            <i class="fa-solid fa-chevron-down vecthare-debug-expand-icon"></i>
                        </div>
                        <div class="vecthare-debug-card-body">
                            <div class="vecthare-debug-query-preview">${escapeHtml(queryPreview)}</div>
                            <div class="vecthare-debug-query-full" style="display: none;">
                                <pre>${escapeHtml(data.query)}</pre>
                            </div>
                        </div>
                    </div>

                    <!-- Pipeline Overview -->
                    <div class="vecthare-debug-pipeline">
                        <div class="vecthare-debug-pipeline-title">
                            <i class="fa-solid fa-diagram-project"></i>
                            RAG Pipeline
                        </div>
                        <div class="vecthare-debug-pipeline-stages">
                            ${createPipelineStage('Vector Search', data.stages.initial.length, data.stages.initial.length, 'fa-database', 'primary', false)}
                            <div class="vecthare-debug-pipeline-arrow">→</div>
                            ${createKeywordBoostStage(data)}
                            <div class="vecthare-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Threshold', data.stages.afterThreshold?.length ?? data.stages.initial.filter(c => c.score >= (data.settings.threshold || 0)).length, data.stages.initial.length, 'fa-filter', 'info', false)}
                            <div class="vecthare-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Decay', data.stages.afterDecay.length, data.stages.afterThreshold?.length ?? 0, 'fa-clock', 'warning', !data.settings.temporal_decay?.enabled)}
                            <div class="vecthare-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Conditions', data.stages.afterConditions.length, data.stages.afterDecay.length, 'fa-code-branch', 'secondary', false)}
                            <div class="vecthare-debug-pipeline-arrow">→</div>
                            ${createPipelineStage('Injected', data.stages.injected.length, data.stages.afterConditions.length, 'fa-syringe', 'success', false)}
                        </div>
                    </div>

                    <!-- Settings Used -->
                    <div class="vecthare-debug-card vecthare-debug-settings">
                        <div class="vecthare-debug-card-header">
                            <i class="fa-solid fa-gear"></i>
                            <span>Settings Used</span>
                        </div>
                        <div class="vecthare-debug-card-body">
                            <div class="vecthare-debug-settings-grid">
                                <div class="vecthare-debug-setting">
                                    <span class="vecthare-debug-setting-label">Threshold</span>
                                    <span class="vecthare-debug-setting-value">${data.settings.threshold || 'N/A'}</span>
                                </div>
                                <div class="vecthare-debug-setting">
                                    <span class="vecthare-debug-setting-label">Top K</span>
                                    <span class="vecthare-debug-setting-value">${data.settings.topK || 'N/A'}</span>
                                </div>
                                <div class="vecthare-debug-setting">
                                    <span class="vecthare-debug-setting-label">Temporal Decay</span>
                                    <span class="vecthare-debug-setting-value">${data.settings.temporal_decay?.enabled ? 'On' : 'Off'}</span>
                                </div>
                                <div class="vecthare-debug-setting">
                                    <span class="vecthare-debug-setting-label">Collection</span>
                                    <span class="vecthare-debug-setting-value vecthare-debug-setting-mono">${data.collectionId || 'Unknown'}</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    ${createCollectionDecisionCard(data)}

                    <!-- Chunks by Stage -->
                    <div class="vecthare-debug-card">
                        <div class="vecthare-debug-card-header">
                            <i class="fa-solid fa-layer-group"></i>
                            <span>Chunks by Stage</span>
                        </div>
                        <div class="vecthare-debug-card-body">
                            <!-- Stage Tabs -->
                            <div class="vecthare-debug-stage-tabs">
                                <button class="vecthare-debug-stage-tab active" data-stage="initial">
                                    Initial (${data.stages.initial.length})
                                </button>
                                <button class="vecthare-debug-stage-tab" data-stage="afterDecay">
                                    After Decay (${data.stages.afterDecay.length})
                                </button>
                                <button class="vecthare-debug-stage-tab" data-stage="afterConditions">
                                    After Conditions (${data.stages.afterConditions.length})
                                </button>
                                <button class="vecthare-debug-stage-tab" data-stage="injected">
                                    Injected (${data.stages.injected.length})
                                </button>
                            </div>

                            <!-- Stage Content -->
                            <div class="vecthare-debug-stage-content" id="vecthare_debug_stage_content">
                                ${renderStageChunks(data.stages.initial, 'initial', data)}
                            </div>
                        </div>
                    </div>

                    <!-- Critical Failure Alert (0 injected) -->
                    ${renderCriticalFailure(data)}

                    <!-- Injection Verification (proof it actually happened) -->
                    ${renderInjectionVerification(data)}

                    <!-- Excluded Chunks Analysis -->
                    ${renderExcludedAnalysis(data)}
                    ${renderDedupInspector(data)}

                    <!-- Developer Trace Log -->
                    ${renderTraceLog(data)}

                    <!-- Per-Chunk Fate Tracking -->
                    ${renderChunkFates(data)}

                </div>
            </div>
        </div>
    `;
}

/**
 * Creates a pipeline stage box
 * @param {string} label - Stage name
 * @param {number} count - Chunks remaining after this stage
 * @param {number} fromCount - Chunks that entered this stage
 * @param {string} icon - FontAwesome icon class
 * @param {string} colorClass - CSS color class
 * @param {boolean} disabled - Whether this stage is disabled/inactive
 */
function createPipelineStage(label, count, fromCount, icon, colorClass, disabled = false) {
    // Only show loss if this stage actually received chunks AND lost some
    const lost = (fromCount > 0 && count < fromCount) ? fromCount - count : 0;
    const disabledClass = disabled ? 'vecthare-debug-stage-disabled' : '';

    return `
        <div class="vecthare-debug-pipeline-stage vecthare-debug-stage-${colorClass} ${disabledClass}">
            <div class="vecthare-debug-stage-icon">
                <i class="fa-solid ${icon}"></i>
            </div>
            <div class="vecthare-debug-stage-count">${count}</div>
            <div class="vecthare-debug-stage-label">${label}${disabled ? ' (off)' : ''}</div>
            ${lost > 0 ? `<div class="vecthare-debug-stage-lost">-${lost}</div>` : ''}
        </div>
    `;
}

/**
 * Creates the keyword boost pipeline stage
 * Shows how many chunks had keywords matched
 */
function createKeywordBoostStage(data) {
    const chunks = data.stages.initial || [];
    const boostedCount = chunks.filter(c => c.keywordMatched || c.keywordBoosted || (c.keywordBoost && c.keywordBoost > 1)).length;

    // Count total matched query keywords across all chunks
    const totalMatchedQueryKeywords = chunks.reduce((sum, c) => {
        return sum + (c.matchedQueryKeywords?.length || 0);
    }, 0);

    // Show total matched keywords as the badge
    const badge = totalMatchedQueryKeywords > 0
        ? `<div class="vecthare-debug-stage-boost">🔑${totalMatchedQueryKeywords}</div>`
        : '';

    return `
        <div class="vecthare-debug-pipeline-stage vecthare-debug-stage-keyword">
            <div class="vecthare-debug-stage-icon">
                <i class="fa-solid fa-tags"></i>
            </div>
            <div class="vecthare-debug-stage-count">${boostedCount}</div>
            <div class="vecthare-debug-stage-label">Keywords</div>
            ${badge}
        </div>
    `;
}

/**
 * Creates collection activation decision card.
 */
function createCollectionDecisionCard(data) {
    const decisions = data.collectionDecisions || [];
    if (!decisions.length) {
        return '';
    }

    const rows = decisions.map(decision => {
        const isQueried = decision.decision === 'queried';
        const statusClass = isQueried ? 'vecthare-fate-injected' : 'vecthare-fate-dropped';
        const locks = [
            ...(decision.chatLocks || []).map(id => `chat:${id}`),
            ...(decision.characterLocks || []).map(id => `char:${id}`),
        ];

        return `
            <div class="vecthare-debug-fate-entry">
                <div class="vecthare-debug-fate-header">
                    <span class="vecthare-debug-hash">${escapeHtml(decision.collectionId || 'unknown')}</span>
                    <span class="vecthare-debug-fate-result ${statusClass}">${isQueried ? 'QUERIED' : 'SKIPPED'}</span>
                </div>
                <div class="vecthare-debug-chunk-meta">
                    <span><strong>Reason:</strong> ${escapeHtml(decision.reason || 'Unknown')}</span>
                    <span><strong>Lock:</strong> ${escapeHtml(decision.lockMode || 'prefer')}</span>
                    <span><strong>Force:</strong> ${escapeHtml(decision.forceMode || 'normal')}</span>
                    ${locks.length ? `<span><strong>Locks:</strong> ${escapeHtml(locks.join(', '))}</span>` : ''}
                </div>
            </div>
        `;
    }).join('');

    return `
        <div class="vecthare-debug-card">
            <div class="vecthare-debug-card-header">
                <i class="fa-solid fa-route"></i>
                <span>Collection Decisions</span>
            </div>
            <div class="vecthare-debug-card-body">
                <div class="vecthare-debug-fate-list">${rows}</div>
            </div>
        </div>
    `;
}

/**
 * Renders chunks for a specific stage
 */
function renderStageChunks(chunks, stageName, data) {
    if (!chunks || chunks.length === 0) {
        return `
            <div class="vecthare-debug-empty">
                <i class="fa-solid fa-inbox"></i>
                <p>No chunks at this stage</p>
            </div>
        `;
    }

    const exclusions = getExclusions(data);
    let html = '<div class="vecthare-debug-chunks-list">';

    chunks.forEach((chunk, idx) => {
        const textPreview = chunk.text
            ? (chunk.text.length > 80 ? chunk.text.substring(0, 80) + '...' : chunk.text)
            : '(text not found)';

        const hasMoreText = chunk.text && chunk.text.length > 80;

        const scoreClass = getScoreClass(chunk.score);
        const decayInfo = chunk.decayApplied
            ? `<span class="vecthare-debug-decay-badge" title="Original: ${chunk.originalScore?.toFixed(3)}">
                   Decay: ${((1 - chunk.decayMultiplier) * 100).toFixed(0)}%↓
               </span>`
            : '';

        // Show matched query keywords badge
        const keywordMatchInfo = chunk.matchedQueryKeywords && chunk.matchedQueryKeywords.length > 0
            ? `<span class="vecthare-debug-keyword-match-badge" title="Matched query keywords: ${chunk.matchedQueryKeywords.join(', ')}">
                   🔑 ${chunk.matchedQueryKeywords.length} keyword${chunk.matchedQueryKeywords.length > 1 ? 's' : ''}
               </span>`
            : '';

        // Build score breakdown showing the math
        const scoreBreakdown = buildScoreBreakdown(chunk);

        // Check if this chunk was excluded in later stages
        const wasExcluded = exclusions.get(chunkKey(chunk))?.label;

        // Build score display - hybrid vs standard
        const isHybrid = chunk.hybridSearch || (chunk.vectorScore !== undefined && chunk.textScore !== undefined);
        let scoreDisplay;
        if (isHybrid) {
            const isRRF = chunk.fusionMethod === 'rrf';

            // RRF scores are small (0.014), but original vector/text scores are still percentages
            if (isRRF) {
                // Final RRF score is raw decimal, but vector/text are still percentages
                const finalScore = (chunk.score || 0).toFixed(4);
                const vectorPct = ((chunk.vectorScore || 0) * 100).toFixed(0);
                const textPct = ((chunk.textScore || 0) * 100).toFixed(0);
                scoreDisplay = `
                    <span class="vecthare-debug-chunk-score-hybrid">
                        <span class="vecthare-score-main ${scoreClass}">${finalScore}</span>
                        <span class="vecthare-score-mini">
                            <span class="vecthare-mini-vector" title="Semantic similarity (Qdrant cosine)">🔷${vectorPct}%</span>
                            <span class="vecthare-mini-text" title="Keyword match score">📝${textPct}%</span>
                        </span>
                    </span>`;
            } else {
                // Show as percentages for weighted fusion
                const finalPct = ((chunk.score || 0) * 100).toFixed(1);
                const vectorPct = ((chunk.vectorScore || 0) * 100).toFixed(0);
                const textPct = ((chunk.textScore || 0) * 100).toFixed(0);
                scoreDisplay = `
                    <span class="vecthare-debug-chunk-score-hybrid">
                        <span class="vecthare-score-main ${scoreClass}">${finalPct}%</span>
                        <span class="vecthare-score-mini">
                            <span class="vecthare-mini-vector" title="Semantic similarity">🔷${vectorPct}%</span>
                            <span class="vecthare-mini-text" title="Keyword match">📝${textPct}%</span>
                        </span>
                    </span>`;
            }
        } else {
            scoreDisplay = `<span class="vecthare-debug-chunk-score ${scoreClass}">${chunk.score?.toFixed(3) || 'N/A'}</span>`;
        }


        html += `
            <div class="vecthare-debug-chunk vecthare-debug-chunk-expandable ${wasExcluded ? 'vecthare-debug-chunk-excluded' : ''}" data-chunk-idx="${idx}">
                <div class="vecthare-debug-chunk-header">
                    <span class="vecthare-debug-chunk-rank">#${idx + 1}</span>
                    ${scoreDisplay}
                    ${keywordMatchInfo}
                    ${decayInfo}
                    ${wasExcluded ? `<span class="vecthare-debug-excluded-badge">${wasExcluded}</span>` : ''}
                    <i class="fa-solid fa-chevron-down vecthare-debug-chunk-expand-icon"></i>
                </div>
                ${scoreBreakdown}
                <div class="vecthare-debug-chunk-text-preview">${escapeHtml(textPreview)}</div>

                <!-- Expanded content (hidden by default) -->
                <div class="vecthare-debug-chunk-expanded" style="display: none;">
                    <div class="vecthare-debug-chunk-fulltext">
                        <div class="vecthare-debug-chunk-fulltext-label">Full Text:</div>
                        <pre>${escapeHtml(chunk.text || '(no text)')}</pre>
                    </div>
                    <div class="vecthare-debug-chunk-meta-full">
                        <div class="vecthare-debug-meta-grid">
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Hash</span>
                                <span class="meta-value">${chunk.hash}</span>
                            </div>
                            ${chunk.index !== undefined ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Message #</span>
                                <span class="meta-value">${chunk.index}</span>
                            </div>` : ''}
                            ${chunk.messageAge !== undefined ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Age</span>
                                <span class="meta-value">${chunk.messageAge} messages</span>
                            </div>` : ''}
                            ${chunk.collection || chunk.collectionId ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Collection</span>
                                <span class="meta-value">${chunk.collection || chunk.collectionId}</span>
                            </div>` : ''}
                            ${chunk.rawBackendScore !== undefined ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Raw backend score</span>
                                <span class="meta-value">${Number(chunk.rawBackendScore).toFixed(6)}</span>
                            </div>
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Fused score / collection rank</span>
                                <span class="meta-value">${Number(chunk.fusedScore).toFixed(6)} / #${chunk.withinCollectionRank}</span>
                            </div>
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Retrieval / collection</span>
                                <span class="meta-value">${escapeHtml(chunk.retrievalMethod || 'unknown')} · ${escapeHtml(chunk.collectionType || 'unknown')} (${chunk.collectionSize ?? 'size unknown'})</span>
                            </div>
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Embedding space</span>
                                <span class="meta-value">${escapeHtml([chunk.embedding?.provider, chunk.embedding?.modelId, chunk.embedding?.dimension, chunk.embedding?.distanceMetric, chunk.embedding?.indexVersion].filter(v => v != null).join(' · ') || 'unknown')}</span>
                            </div>
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Sub-scores</span>
                                <span class="meta-value">lexical=${chunk.subScores?.lexical ?? 'n/a'}, vector=${chunk.subScores?.vector ?? 'n/a'}, reranker=${chunk.subScores?.reranker ?? 'n/a'}</span>
                            </div>` : ''}
                            ${chunk.metadata?.keywords?.length ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Keywords</span>
                                <span class="meta-value">${escapeHtml(chunk.metadata.keywords.map(k => typeof k === 'object' ? `${k.text}(${k.weight}x)` : k).join(', '))}</span>
                            </div>` : ''}
                            ${chunk.matchedQueryKeywords?.length ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Matched Query Keywords</span>
                                <span class="meta-value vecthare-matched-keywords">${chunk.matchedQueryKeywords.join(', ')}</span>
                            </div>` : ''}
                            ${chunk.vectorRank !== undefined ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Vector Rank</span>
                                <span class="meta-value">#${chunk.vectorRank}</span>
                            </div>` : ''}
                            ${chunk.keywordRank !== undefined && chunk.keywordRank !== Infinity ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Keyword Rank</span>
                                <span class="meta-value">#${chunk.keywordRank}</span>
                            </div>` : ''}
                            ${chunk.matchedKeywords !== undefined ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Keywords Matched</span>
                                <span class="meta-value">${Array.isArray(chunk.matchedKeywords) ? chunk.matchedKeywords.length : chunk.matchedKeywords} keyword${(Array.isArray(chunk.matchedKeywords) ? chunk.matchedKeywords.length : chunk.matchedKeywords) !== 1 ? 's' : ''}</span>
                            </div>` : ''}
                            ${chunk.fusionMethod ? `
                            <div class="vecthare-debug-meta-item">
                                <span class="meta-label">Fusion Method</span>
                                <span class="meta-value">${chunk.fusionMethod.toUpperCase()}</span>
                            </div>` : ''}
                        </div>
                    </div>
                </div>

                <!-- Collapsed meta (shown when collapsed) -->
                <div class="vecthare-debug-chunk-meta">
                    <span>Hash: ${String(chunk.hash).substring(0, 12)}...</span>
                    ${chunk.index !== undefined ? `<span>Msg #${chunk.index}</span>` : ''}
                    ${hasMoreText ? `<span class="vecthare-debug-click-hint">Click to expand</span>` : ''}
                </div>
            </div>
        `;
    });

    html += '</div>';
    return html;
}

const exclusionReasons = {
    context: ['Already in chat', 'No change needed. Lower Dedup Depth to allow older messages to resurface.'],
    text: ['Duplicate text', 'Compare the matching entries. Whitespace differences are ignored.'],
    hash: ['Duplicate hash', 'Check the collection for repeated copies of the same chunk.'],
    source: ['Same source location', 'Check the matching fields in the Deduplication Inspector below.'],
    tokens: ['Lore token limit', 'Raise Lore Token Limit or shorten the entry.'],
    topK: ['Top K limit reached', 'Raise Max Entries to Inject to allow more results.'],
    deltaCount: ['New lore count limit', 'Turn off Keep Retrieved Lore Stable to refresh all lore each turn.'],
    deltaTokens: ['New lore token limit', 'Raise New Lore Per Turn Limit.'],
    recallCount: ['Recall count limit', 'Check the chat_recall_k setting.'],
    recallSource: ['No unique hidden message', 'Check whether the original message was edited, deleted or already visible.'],
    recallChars: ['Recall character limit', 'Raise Recalled Messages Limit.'],
    threshold: ['Below threshold', 'Lower Score Threshold to include weaker matches.'],
    decay: ['Lost to temporal decay', 'Review the temporal decay settings.'],
    group: ['Exclusive group', 'Review the group membership and the score of the winning chunk.'],
    sticky: ['Already in stable lore', 'The cached block already contains this text.'],
    unknown: ['Reason unavailable', 'Check the trace for group filtering or summary expansion. Run a new search if this report predates detailed tracking.'],
};

function chunkKey(chunk) {
    return JSON.stringify([chunk.collectionId, String(chunk.hash)]);
}

// Match by collection as different collections can reuse a hash. Never infer
// an exhausted budget from the difference between two stage counts.
function getExclusions(data) {
    const { initial, injected, afterThreshold, afterDecay } = data.stages;
    const kept = new Set(injected.map(chunkKey));
    const decisions = new Map((data.exclusions || []).map(row => [chunkKey(row), row]));
    const passedThreshold = new Set(afterThreshold.map(chunkKey));
    const survived = new Set(afterDecay.map(chunkKey));
    const excluded = new Map();
    for (const chunk of initial) {
        const key = chunkKey(chunk);
        if (kept.has(key)) continue;
        const decision = decisions.get(key);
        let reason = decision?.reason;
        if (!reason && !passedThreshold.has(key) && chunk.score < data.settings.threshold) reason = 'threshold';
        if (!reason && passedThreshold.has(key) && !survived.has(key)) reason = 'decay';
        const [label, fix] = exclusionReasons[reason] ?? exclusionReasons.unknown;
        const detail = decision?.detail ? ` — ${decision.detail}` : '';
        excluded.set(key, { label, fix, description: `${chunk.collectionId || data.collectionId} #${chunk.hash}${detail}` });
    }
    return excluded;
}

/**
 * Builds a score breakdown showing the math behind the final score
 * Shows: vectorScore × keywordBoost × decayMultiplier = finalScore
 * For hybrid search: shows vector and text scores separately
 */
function buildScoreBreakdown(chunk) {
    // Check if this is a hybrid search result
    const isHybridSearch = chunk.hybridSearch || (chunk.vectorScore !== undefined && chunk.textScore !== undefined);

    if (isHybridSearch) {
        // Hybrid search breakdown - show vector and text scores
        const fusionMethod = chunk.fusionMethod || 'rrf';
        const isRRF = fusionMethod === 'rrf';
        const hasTextMatch = (chunk.textScore || 0) > 0.01;

        let matchIndicator = '';
        if (!hasTextMatch) {
            matchIndicator = '<span class="vecthare-score-warning" title="No keyword match - semantic only">⚠️</span>';
        } else {
            matchIndicator = '<span class="vecthare-score-good" title="Both semantic and keyword match">✓</span>';
        }

        // RRF final score is raw, but vector/text scores are still percentages (from Qdrant)
        let vectorDisplay, textDisplay, finalDisplay;
        if (isRRF) {
            vectorDisplay = ((chunk.vectorScore || 0) * 100).toFixed(0) + '%';  // Qdrant cosine
            textDisplay = ((chunk.textScore || 0) * 100).toFixed(0) + '%';     // Keyword match
            finalDisplay = (chunk.score || 0).toFixed(4);                      // RRF fusion
        } else {
            vectorDisplay = ((chunk.vectorScore || 0) * 100).toFixed(0) + '%';
            textDisplay = ((chunk.textScore || 0) * 100).toFixed(0) + '%';
            finalDisplay = ((chunk.score || 0) * 100).toFixed(1) + '%';
        }

        return `<div class="vecthare-debug-score-breakdown vecthare-hybrid-breakdown">
            <div class="vecthare-hybrid-scores">
                <span class="vecthare-score-vector-badge" title="Semantic similarity">🔷 Vector: ${vectorDisplay}</span>
                <span class="vecthare-score-text-badge" title="Keyword/BM25 match">📝 Text: ${textDisplay}</span>
                ${matchIndicator}
            </div>
            <div class="vecthare-score-math">
                <span class="vecthare-score-fusion">${fusionMethod.toUpperCase()}</span>
                <span class="vecthare-score-operator">→</span>
                <span class="vecthare-score-final">${finalDisplay}</span>
            </div>
        </div>`;
    }

    // Standard (non-hybrid) breakdown
    // Get the original vector similarity score (before any boosts)
    const vectorScore = chunk.originalScore ?? chunk.score;
    const keywordBoost = chunk.keywordBoost ?? 1.0;
    const decayMultiplier = chunk.decayMultiplier ?? 1.0;
    const finalScore = chunk.score;

    // Only show breakdown if there's something to break down
    const hasKeywordBoost = keywordBoost && keywordBoost !== 1.0;
    const hasDecay = chunk.decayApplied && decayMultiplier !== 1.0;

    if (!hasKeywordBoost && !hasDecay && vectorScore === finalScore) {
        // No modifications, just show vector score
        return `<div class="vecthare-debug-score-breakdown">
            <span class="vecthare-score-math">Vector: ${vectorScore?.toFixed(3) || 'N/A'}</span>
        </div>`;
    }

    // Build the math equation
    let mathParts = [];
    mathParts.push(`<span class="vecthare-score-vector">${vectorScore?.toFixed(3) || '?'}</span>`);

    if (hasKeywordBoost) {
        // Show keyword breakdown with weights if available
        let boostTitle = 'Keyword boost';
        if (chunk.matchedKeywordsWithWeights?.length > 0) {
            const kwDetails = chunk.matchedKeywordsWithWeights.map(k =>
                `${k.text}: +${((k.weight - 1) * 100).toFixed(0)}%`
            ).join(', ');
            boostTitle = `Additive boost: ${kwDetails}`;
        } else if (chunk.matchedKeywords?.length > 0) {
            boostTitle = `Matched: ${chunk.matchedKeywords.join(', ')}`;
        }
        mathParts.push(`<span class="vecthare-score-operator">×</span>`);
        mathParts.push(`<span class="vecthare-score-boost" title="${boostTitle}">${keywordBoost.toFixed(2)}x</span>`);
    }

    if (hasDecay) {
        mathParts.push(`<span class="vecthare-score-operator">×</span>`);
        mathParts.push(`<span class="vecthare-score-decay" title="Age: ${chunk.messageAge || '?'} msgs">${decayMultiplier.toFixed(2)}↓</span>`);
    }

    mathParts.push(`<span class="vecthare-score-operator">=</span>`);
    mathParts.push(`<span class="vecthare-score-final">${finalScore?.toFixed(3) || '?'}</span>`);

    // Add keyword matches with weights if present
    let keywordInfo = '';
    if (chunk.matchedKeywordsWithWeights?.length > 0) {
        const kwStr = chunk.matchedKeywordsWithWeights.map(k =>
            k.weight !== 1.5 ? `${k.text} (${k.weight}x)` : k.text
        ).join(', ');
        keywordInfo = `<div class="vecthare-score-keywords">Keywords: ${kwStr}</div>`;
    } else if (chunk.matchedKeywords?.length > 0) {
        keywordInfo = `<div class="vecthare-score-keywords">Keywords: ${chunk.matchedKeywords.join(', ')}</div>`;
    }

    return `<div class="vecthare-debug-score-breakdown">
        <div class="vecthare-score-math">${mathParts.join(' ')}</div>
        ${keywordInfo}
    </div>`;
}

/**
 * Renders critical failure alert when 0 chunks were injected
 * Diagnoses the pipeline and provides actionable fixes
 */
/**
 * Renders injection verification card - proof that injection actually happened
 */
function renderInjectionVerification(data) {
    // Only show if there were injected chunks
    if (!data.injection || data.stages.injected.length === 0) {
        return '';
    }

    const { verified, text, position, depth, charCount } = data.injection;
    const statusClass = verified ? 'vecthare-verification-success' : 'vecthare-verification-failed';
    const statusIcon = verified ? 'fa-circle-check' : 'fa-circle-xmark';
    const statusText = verified ? 'VERIFIED' : 'VERIFICATION FAILED';

    // Position label
    const positionLabels = {
        0: 'After Main Prompt',
        1: 'In-chat @ Depth',
        2: 'Before Main Prompt',
        3: 'After Character Defs',
        4: 'Before Character Defs',
        5: 'At End of Chat',
        6: 'Before AN/Author\'s Note'
    };
    const positionLabel = positionLabels[position] || `Position ${position}`;

    return `
        <div class="vecthare-debug-card vecthare-debug-verification ${statusClass}">
            <div class="vecthare-debug-card-header vecthare-debug-clickable" id="vecthare_verification_header">
                <i class="fa-solid ${statusIcon}"></i>
                <span>Injection Verification</span>
                <span class="vecthare-verification-badge ${statusClass}">${statusText}</span>
                <i class="fa-solid fa-chevron-down vecthare-debug-expand-icon"></i>
            </div>
            <div class="vecthare-debug-card-body">
                <div class="vecthare-verification-summary">
                    <div class="vecthare-verification-stat">
                        <span class="stat-label">Position</span>
                        <span class="stat-value">${positionLabel}</span>
                    </div>
                    <div class="vecthare-verification-stat">
                        <span class="stat-label">Depth</span>
                        <span class="stat-value">${depth}</span>
                    </div>
                    <div class="vecthare-verification-stat">
                        <span class="stat-label">Characters</span>
                        <span class="stat-value">${charCount.toLocaleString()}</span>
                    </div>
                </div>
                <div class="vecthare-verification-text-wrapper" style="display: none;">
                    <div class="vecthare-verification-text-label">Actual Injected Text:</div>
                    <pre class="vecthare-verification-text">${escapeHtml(text)}</pre>
                </div>
            </div>
        </div>
    `;
}

function vectorSearchFailures(data) {
    return (data.trace || []).filter(entry => entry.stage === 'vector_search' && entry.error);
}

function renderCriticalFailure(data) {
    // Only show if we got 0 injected chunks
    if (data.stages.injected.length > 0) {
        return '';
    }

    // Diagnose the pipeline step by step
    const diagnosis = diagnosePipeline(data);

    // Build a one-line summary of what went wrong
    const failedStage = diagnosis.find(d => d.isCause);
    const failureSummary = failedStage
        ? `Failed at: ${failedStage.label}`
        : 'Unknown failure point';

    return `
        <div class="vecthare-debug-critical-failure">
            <div class="vecthare-debug-critical-header">
                <div class="vecthare-debug-critical-icon">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                </div>
                <div>
                    <div class="vecthare-debug-critical-title">No Chunks Injected — ${failureSummary}</div>
                    <div class="vecthare-debug-critical-subtitle">
                        ${vectorSearchFailures(data).length > 0
                            ? 'Vector search encountered an error; see the details below'
                            : data.stages.initial.length === 0
                            ? 'Vector search returned no results'
                            : `${data.stages.initial.length} chunks retrieved, but all were filtered out before injection`}
                    </div>
                </div>
            </div>

            <div class="vecthare-debug-diagnosis">
                <div class="vecthare-debug-diagnosis-title">
                    <i class="fa-solid fa-stethoscope"></i>
                    Pipeline Diagnosis
                </div>

                ${diagnosis.map((item, idx) => `
                    <div class="vecthare-debug-diagnosis-item ${item.isCause ? 'is-cause' : ''} ${item.isOk ? 'is-ok' : ''}">
                        <div class="vecthare-debug-diagnosis-number">${idx + 1}</div>
                        <div class="vecthare-debug-diagnosis-content">
                            <div class="vecthare-debug-diagnosis-label">
                                ${item.label}
                                <span class="vecthare-debug-diagnosis-status ${item.isOk ? 'status-ok' : 'status-fail'}">
                                    ${item.isOk ? '✓ OK' : '✗ FAILED'}
                                </span>
                            </div>
                            <div class="vecthare-debug-diagnosis-detail">${escapeHtml(item.detail)}</div>
                            ${item.fix ? `
                                <div class="vecthare-debug-diagnosis-fix">
                                    <strong>Fix:</strong> ${escapeHtml(item.fix)}
                                </div>
                            ` : ''}
                        </div>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

/**
 * Diagnoses the RAG pipeline to find where and why chunks were lost
 * Returns bespoke, specific fixes based on the actual data
 * @returns {Array<{label: string, detail: string, fix?: string, isCause: boolean, isOk: boolean}>}
 */
function diagnosePipeline(data) {
    const diagnosis = [];
    const threshold = data.settings.threshold || 0;
    const temporalDecay = data.settings.temporal_decay;

    // Step 1: Initial Vector Search
    const initialCount = data.stages.initial.length;
    if (initialCount === 0) {
        const failures = vectorSearchFailures(data);
        if (failures.length) {
            return failures.map(entry => ({
                label: 'Vector Search',
                detail: `${entry.collectionId ? `Query failed for "${entry.collectionId}"` : entry.action || 'Vector search failed'}: ${entry.error}`,
                fix: 'Resolve the reported search error, then retry. Use Copy Debug to include the full trace when reporting the issue.',
                isCause: true,
                isOk: false,
            }));
        }
        diagnosis.push({
            label: 'Vector Search',
            detail: `No matches returned from vector database for collection "${data.collectionId}".`,
            fix: `Open Database Browser and check if "${data.collectionId}" contains chunks. If chunks are present, use Copy Debug to check the search trace and verify the embedding endpoint, source/model namespace and collection filters.`,
            isCause: true,
            isOk: false
        });
        return diagnosis;
    }

    // Analyze initial chunks in detail
    const scores = data.stages.initial.map(c => c.score || 0);
    const bestScore = Math.max(...scores);
    const worstScore = Math.min(...scores);
    const avgScore = scores.reduce((a, b) => a + b, 0) / scores.length;

    diagnosis.push({
        label: 'Vector Search',
        detail: `Retrieved ${initialCount} chunks. Scores: best ${bestScore.toFixed(3)}, worst ${worstScore.toFixed(3)}, avg ${avgScore.toFixed(3)}`,
        isCause: false,
        isOk: true
    });

    // Step 2: Threshold Filter - find chunks that would fail
    const aboveThreshold = data.stages.initial.filter(c => (c.score || 0) >= threshold);
    const belowThreshold = data.stages.initial.filter(c => (c.score || 0) < threshold);

    if (aboveThreshold.length === 0) {
        // ALL chunks failed threshold - give very specific fix
        const marginNeeded = (threshold - bestScore).toFixed(3);
        const suggestedThreshold = Math.max(0, bestScore - 0.02).toFixed(2);

        // Find the closest chunk to the threshold
        const closestChunk = data.stages.initial.reduce((closest, chunk) => {
            const diff = threshold - (chunk.score || 0);
            const closestDiff = threshold - (closest.score || 0);
            return diff < closestDiff ? chunk : closest;
        });

        diagnosis.push({
            label: 'Threshold Filter',
            detail: `All ${initialCount} chunks rejected. Your threshold is ${threshold}, but the best match only scored ${bestScore.toFixed(3)} (${marginNeeded} short).`,
            fix: `Change threshold from ${threshold} → ${suggestedThreshold}. Your closest chunk "${truncateText(closestChunk.text, 50)}" scored ${closestChunk.score?.toFixed(3)}.`,
            isCause: true,
            isOk: false
        });
        return diagnosis;
    } else if (belowThreshold.length > 0) {
        // Some chunks failed - show which ones and why
        const justMissed = belowThreshold.filter(c => (c.score || 0) >= threshold - 0.1);
        let detail = `${aboveThreshold.length}/${initialCount} passed threshold (${threshold}).`;
        if (justMissed.length > 0) {
            detail += ` ${justMissed.length} chunks just missed (within 0.1 of threshold).`;
        }
        diagnosis.push({
            label: 'Threshold Filter',
            detail: detail,
            isCause: false,
            isOk: true
        });
    } else {
        diagnosis.push({
            label: 'Threshold Filter',
            detail: `All ${initialCount} chunks passed threshold (${threshold}).`,
            isCause: false,
            isOk: true
        });
    }

    // Step 3: Temporal Decay - analyze actual decay impact
    const afterDecay = data.stages.afterDecay;
    const afterDecayCount = afterDecay.length;

    if (temporalDecay?.enabled) {
        // Find chunks that were lost specifically to decay
        const lostToDecay = aboveThreshold.filter(chunk => {
            return !afterDecay.some(dc => dc.hash === chunk.hash);
        });

        if (afterDecayCount === 0 && aboveThreshold.length > 0) {
            // All chunks killed by decay - analyze the decay impact
            const decayedChunks = aboveThreshold.map(chunk => {
                const afterDecayChunk = data.stages.initial.find(c => c.hash === chunk.hash);
                return {
                    ...chunk,
                    originalScore: chunk.originalScore || chunk.score,
                    finalScore: afterDecayChunk?.score || 0,
                    age: chunk.messageAge || 'unknown'
                };
            });

            // Find the chunk that was closest to surviving
            const bestSurvivor = decayedChunks.reduce((best, chunk) => {
                return (chunk.finalScore || 0) > (best.finalScore || 0) ? chunk : best;
            });

            const decayStrength = temporalDecay.strength || temporalDecay.rate || 'unknown';
            const halfLife = temporalDecay.halfLife || temporalDecay.half_life || 'unknown';

            diagnosis.push({
                label: 'Temporal Decay',
                detail: `All ${aboveThreshold.length} chunks fell below threshold after decay. Best surviving score was ${bestSurvivor.finalScore?.toFixed(3) || 'N/A'} (age: ${bestSurvivor.age} messages).`,
                fix: `Your decay settings (strength: ${decayStrength}, half-life: ${halfLife}) are too aggressive. Either disable temporal decay, or increase half-life to preserve older messages longer.`,
                isCause: true,
                isOk: false
            });
            return diagnosis;
        } else if (lostToDecay.length > 0) {
            // Some chunks lost to decay - show specifics
            const oldestLost = lostToDecay.reduce((oldest, c) => {
                return (c.messageAge || 0) > (oldest.messageAge || 0) ? c : oldest;
            });
            diagnosis.push({
                label: 'Temporal Decay',
                detail: `${afterDecayCount}/${aboveThreshold.length} survived decay. Lost ${lostToDecay.length} chunks, oldest was ${oldestLost.messageAge || '?'} messages ago.`,
                isCause: false,
                isOk: true
            });
        } else {
            diagnosis.push({
                label: 'Temporal Decay',
                detail: `All ${afterDecayCount} chunks survived decay.`,
                isCause: false,
                isOk: true
            });
        }
    } else {
        diagnosis.push({
            label: 'Temporal Decay',
            detail: 'Disabled.',
            isCause: false,
            isOk: true
        });
    }

    // Step 4: Condition Filtering - analyze what conditions failed
    const afterConditions = data.stages.afterConditions;
    const afterConditionsCount = afterConditions.length;

    // Find chunks lost to conditions
    const lostToConditions = afterDecay.filter(chunk => {
        return !afterConditions.some(cc => cc.hash === chunk.hash);
    });

    if (afterConditionsCount === 0 && afterDecayCount > 0) {
        // All chunks failed conditions - try to determine why
        const chunksWithConditions = afterDecay.filter(c => c.metadata?.conditions);

        if (chunksWithConditions.length > 0) {
            // Chunks had explicit conditions that failed
            const conditionTypes = [...new Set(chunksWithConditions.map(c =>
                c.metadata.conditions?.type || 'unknown'
            ))];
            diagnosis.push({
                label: 'Condition Filtering',
                detail: `All ${afterDecayCount} chunks failed their conditions. Condition types present: ${conditionTypes.join(', ')}.`,
                fix: `Check the conditions on your chunks. ${chunksWithConditions.length} chunks have explicit conditions (${conditionTypes.join(', ')}). These may be character filters, keyword requirements, or custom rules that aren't being met.`,
                isCause: true,
                isOk: false
            });
        } else {
            // No explicit conditions - might be protected messages or other filtering
            diagnosis.push({
                label: 'Condition Filtering',
                detail: `All ${afterDecayCount} chunks were filtered out. This may be due to message protection settings.`,
                fix: `Check if these messages fall within your "protect recent N messages" setting. Messages in the protected range won't be injected as RAG context.`,
                isCause: true,
                isOk: false
            });
        }
        return diagnosis;
    } else if (lostToConditions.length > 0) {
        diagnosis.push({
            label: 'Condition Filtering',
            detail: `${afterConditionsCount}/${afterDecayCount} passed conditions. ${lostToConditions.length} filtered out.`,
            isCause: false,
            isOk: true
        });
    } else {
        diagnosis.push({
            label: 'Condition Filtering',
            detail: `All ${afterConditionsCount} chunks passed.`,
            isCause: false,
            isOk: true
        });
    }

    // Step 5: Final Injection
    const injected = data.stages.injected;
    const injectedCount = injected.length;

    const exclusions = [...getExclusions(data).values()];
    if (exclusions.length && !injectedCount) {
        diagnosis.push({
            label: 'Injection',
            detail: [...new Set(exclusions.map(row => row.label))].join(', '),
            fix: 'See Exclusion Analysis for each affected chunk and the relevant settings.',
            isCause: true,
            isOk: false,
        });
    }

    // Fallback if we somehow still have 0 injected and no cause found
    if (injectedCount === 0 && !diagnosis.some(d => d.isCause)) {
        diagnosis.push({
            label: 'Unknown',
            detail: 'Pipeline completed but no chunks were injected. No specific cause identified.',
            fix: `This may be a bug. Open DevTools (F12) → Console tab, look for "VectHare" errors, and report the issue with console output.`,
            isCause: true,
            isOk: false
        });
    }

    return diagnosis;
}

/**
 * Truncates text to specified length with ellipsis
 */
function truncateText(text, maxLength) {
    if (!text) return '(no text)';
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength) + '...';
}

/**
 * Renders analysis of why chunks were excluded
 */
function renderExcludedAnalysis(data) {
    const excluded = getExclusions(data);
    if (!excluded.size) return '';

    const groups = new Map();
    for (const { label, fix, description } of excluded.values()) {
        if (!groups.has(label)) groups.set(label, { fix, rows: [] });
        groups.get(label).rows.push(description);
    }
    return `
        <div class="vecthare-debug-card vecthare-debug-exclusions">
            <div class="vecthare-debug-card-header">
                <i class="fa-solid fa-filter-circle-xmark"></i>
                <span>Exclusion Analysis</span>
                <span class="vecthare-debug-exclusion-count">${excluded.size} excluded</span>
            </div>
            <div class="vecthare-debug-card-body">
                ${[...groups].map(([label, { fix, rows }]) => `
                    <div class="vecthare-debug-exclusion-category">
                        <div class="vecthare-debug-exclusion-info">
                            <strong>${rows.length} · ${label}</strong>
                            <small>${fix}</small>
                            <details>
                                <summary>Show affected chunks</summary>
                                ${rows.map(row => `<div>${escapeHtml(row)}</div>`).join('')}
                            </details>
                        </div>
                    </div>`).join('')}
            </div>
        </div>
    `;
}

// Use the keys actually matched during selection, including on cached hits.
// A displayed fallback index or an equal UID alone does not trigger this rule.
function renderDedupInspector(data) {
    if (!data.collisions?.length) return '';
    const rows = [
        ['collectionId', 'Collection', c => c.collectionId ?? c.metadata?.collectionId],
        ['entryName', 'Entry', c => c.metadata?.entryName],
        ['entryUid', 'Entry UID', c => c.metadata?.entryUid ?? c.metadata?.uid],
        ['chunkId', 'Chunk ID', c => c.metadata?.chunkId],
        ['messageId', 'Message ID', c => c.metadata?.messageId],
        ['index', 'Index', c => c.metadata?.index],
        ['hash', 'Hash', c => c.hash ?? c.metadata?.hash],
        ['text', 'Text preview', c => truncateText(c.text ?? c.metadata?.text, 180)],
    ];
    const display = value => escapeHtml(String(value == null || value === '' ? '—' : value));
    return `
        <div class="vecthare-debug-card vecthare-dedup">
            <div class="vecthare-debug-card-header">Deduplication Inspector</div>
            <div class="vecthare-debug-card-body">
                <small>Highlighted rows triggered the match. Text matching ignores extra whitespace.</small>
                ${data.collisions.map(({ skipped, match, fields }, i) => {
                    const names = fields.map(field => rows.find(row => row[0] === field)[1]);
                    const indexOnly = fields.length === 1 && fields[0] === 'index';
                    const otherRules = names.filter((_, j) => fields[j] !== 'index');
                    return `
                        <details ${i === 0 ? 'open' : ''}>
                            <summary>#${display(skipped.hash)} matched #${display(match.hash)} on ${names.join(', ')}</summary>
                            <table>
                                <thead><tr><th>Field</th><th>Skipped</th><th>Selected first</th></tr></thead>
                                <tbody>${rows.map(([field, label, read]) => `
                                    <tr class="${fields.includes(field) ? 'vecthare-dedup-match' : ''}">
                                        <th scope="row">${label}${fields.includes(field) ? ' ✓' : ''}</th>
                                        <td>${display(read(skipped))}</td><td>${display(read(match))}</td>
                                    </tr>`).join('')}</tbody>
                            </table>
                            <p>${indexOnly
                                ? 'Without the index rule, this pair would be distinct. Uncheck Same index under Deduplication rules.'
                                : `Review ${otherRules.join(', ')} under Deduplication rules if these are distinct entries.`}</p>
                        </details>`;
                }).join('')}
            </div>
        </div>`;
}

/**
 * Gets CSS class for score value
 */
function getScoreClass(score) {
    if (score >= 0.7) return 'vecthare-debug-score-high';
    if (score >= 0.4) return 'vecthare-debug-score-medium';
    return 'vecthare-debug-score-low';
}

/**
 * Gets human-readable time ago string
 */
function getTimeAgo(timestamp) {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);

    if (seconds < 60) return 'Just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return new Date(timestamp).toLocaleString();
}

/**
 * Escapes HTML special characters
 */

// ============================================================================
// DEVELOPER TRACE LOG
// ============================================================================

/**
 * Renders the full trace log for debugging
 */
function renderTraceLog(data) {
    if (!data.trace || data.trace.length === 0) {
        return '';
    }

    const startTime = data.trace[0]?.time || data.timestamp;

    return `
        <div class="vecthare-debug-card vecthare-debug-trace">
            <div class="vecthare-debug-card-header">
                <i class="fa-solid fa-terminal"></i>
                <span>Pipeline Trace Log</span>
                <button class="vecthare-debug-toggle-btn" id="vecthare_toggle_trace">
                    <i class="fa-solid fa-chevron-down"></i>
                </button>
            </div>
            <div class="vecthare-debug-card-body vecthare-debug-trace-body" id="vecthare_trace_body" style="display: none;">
                <div class="vecthare-debug-trace-list">
                    ${data.trace.map((entry, idx) => {
                        const relTime = entry.time - startTime;
                        const stageClass = getStageClass(entry.stage);
                        const detailsJson = JSON.stringify(
                            Object.fromEntries(
                                Object.entries(entry).filter(([k]) => !['time', 'stage', 'action'].includes(k))
                            ),
                            null, 2
                        );

                        return `
                            <div class="vecthare-debug-trace-entry ${stageClass}">
                                <div class="vecthare-debug-trace-time">+${relTime}ms</div>
                                <div class="vecthare-debug-trace-stage">${entry.stage}</div>
                                <div class="vecthare-debug-trace-action">${escapeHtml(entry.action)}</div>
                                ${detailsJson !== '{}' ? `
                                    <pre class="vecthare-debug-trace-details">${escapeHtml(detailsJson)}</pre>
                                ` : ''}
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Renders per-chunk fate tracking
 */
function renderChunkFates(data) {
    if (!data.chunkFates || Object.keys(data.chunkFates).length === 0) {
        return '';
    }

    const fates = Object.values(data.chunkFates);
    const dropped = fates.filter(f => f.finalFate === 'dropped');
    const injected = fates.filter(f => f.finalFate === 'injected');

    return `
        <div class="vecthare-debug-card vecthare-debug-fates">
            <div class="vecthare-debug-card-header">
                <i class="fa-solid fa-route"></i>
                <span>Chunk Fate Tracker</span>
                <span class="vecthare-debug-fate-summary">
                    <span class="vecthare-fate-injected">${injected.length} injected</span>
                    <span class="vecthare-fate-dropped">${dropped.length} dropped</span>
                </span>
                <button class="vecthare-debug-toggle-btn" id="vecthare_toggle_fates">
                    <i class="fa-solid fa-chevron-down"></i>
                </button>
            </div>
            <div class="vecthare-debug-card-body vecthare-debug-fates-body" id="vecthare_fates_body" style="display: none;">
                <div class="vecthare-debug-fates-list">
                    ${fates.map(fate => {
                        const isDropped = fate.finalFate === 'dropped';
                        const hashShort = String(fate.hash).substring(0, 12);

                        return `
                            <div class="vecthare-debug-fate-entry ${isDropped ? 'fate-dropped' : 'fate-injected'}">
                                <div class="vecthare-debug-fate-header">
                                    <span class="vecthare-debug-fate-hash" title="${fate.hash}">${hashShort}...</span>
                                    <span class="vecthare-debug-fate-result ${isDropped ? 'result-dropped' : 'result-injected'}">
                                        ${isDropped ? `✗ Dropped at ${fate.droppedAt}` : '✓ Injected'}
                                    </span>
                                </div>
                                ${isDropped && fate.finalReason ? `
                                    <div class="vecthare-debug-fate-reason">${escapeHtml(fate.finalReason)}</div>
                                ` : ''}
                                <div class="vecthare-debug-fate-journey">
                                    ${fate.stages.map(s => `
                                        <span class="vecthare-fate-stage ${s.fate === 'dropped' ? 'stage-dropped' : s.fate === 'injected' ? 'stage-injected' : 'stage-passed'}">
                                            ${s.stage}${s.fate === 'dropped' ? ' ✗' : s.fate === 'injected' ? ' ✓' : ''}
                                        </span>
                                    `).join('<span class="vecthare-fate-arrow">→</span>')}
                                </div>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        </div>
    `;
}

/**
 * Gets CSS class for trace stage
 */
function getStageClass(stage) {
    const stageClasses = {
        'init': 'trace-init',
        'vector_search': 'trace-search',
        'threshold': 'trace-threshold',
        'decay': 'trace-decay',
        'conditions': 'trace-conditions',
        'injection': 'trace-injection',
        'final': 'trace-final'
    };
    return stageClasses[stage] || 'trace-default';
}

/**
 * Generates diagnostic dump for debugging
 */
function generateDiagnosticDump(data) {
    const d = data;
    const s = d.settings;
    const st = d.stages;

    // Chunk fates - readable format
    const fates = Object.values(d.chunkFates || {});
    const fatesSummary = fates.map(f => {
        const journey = f.stages.map(s => {
            const status = s.fate === 'passed' ? '✓' : s.fate === 'dropped' ? '✗' : '→';
            return `${s.stage}${status}`;
        }).join(' → ');
        const result = f.finalFate === 'dropped'
            ? `DROPPED at ${f.droppedAt}: ${f.finalReason || 'unknown'}`
            : f.finalFate === 'injected' ? 'INJECTED' : 'unknown';
        return `  [${String(f.hash).slice(0,10)}] ${journey}\n    Result: ${result}`;
    });

    // Trace - readable
    const startTime = d.trace?.[0]?.time || d.timestamp;
    const traceLines = (d.trace || []).map(t => {
        const ms = t.time - startTime;
        const details = Object.entries(t)
            .filter(([k]) => !['time', 'stage', 'action'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(', ');
        return `  +${String(ms).padStart(4)}ms [${t.stage.padEnd(12)}] ${t.action}${details ? '\n           ' + details : ''}`;
    });

    // Injection info - skipped duplicates (chunks already in context)
    const skippedCount = d.stats?.skippedDuplicates || 0;
    // Build human-readable dump
    const dump = `VECTHARE DEBUG DUMP
${'='.repeat(50)}
Time: ${new Date(d.timestamp).toLocaleString()}
Collection: ${d.collectionId}

SETTINGS
  Threshold: ${s.threshold}
  Top K: ${s.topK}
  Min Chat Length: ${s.min_chat_length ?? 0} (current: ${s.chatLength} messages)
  Temporal Decay: ${s.temporal_decay?.enabled ? `ON (half-life: ${s.temporal_decay.halfLife || s.temporal_decay.half_life})` : 'OFF'}

PIPELINE RESULTS
  Vector Search: ${st.initial?.length || 0} chunks retrieved
  After Threshold: ${st.afterThreshold?.length || 0} passed (threshold: ${s.threshold})
  After Decay: ${st.afterDecay?.length || 0} survived
  After Conditions: ${st.afterConditions?.length || 0} passed
  Final Injected: ${st.injected?.length || 0}

EXCLUSION ANALYSIS
  ${[...getExclusions(data).values()].map(row => `${row.label} — ${row.description}`).join('\n  ') || 'None'}

INITIAL SCORES (top 10)
  ${st.initial?.slice(0, 10).map((c, i) => {
      const parts = [`#${i+1}: ${c.score?.toFixed(3)}`];
      if (c.originalScore !== undefined && c.originalScore !== c.score) {
          parts.push(`(vector: ${c.originalScore?.toFixed(3)}`);
          if (c.keywordBoost && c.keywordBoost !== 1.0) {
              parts.push(`× ${c.keywordBoost?.toFixed(2)}x boost`);
          }
          if (c.decayMultiplier && c.decayMultiplier !== 1.0) {
              parts.push(`× ${c.decayMultiplier?.toFixed(2)} decay`);
          }
          parts.push(')');
      }
      if (c.matchedKeywordsWithWeights?.length > 0) {
          const kwStr = c.matchedKeywordsWithWeights.map(k =>
              k.weight !== 1.5 ? `${k.text}(${k.weight}x)` : k.text
          ).join(', ');
          parts.push(`[keywords: ${kwStr}]`);
      } else if (c.matchedKeywords?.length > 0) {
          parts.push(`[keywords: ${c.matchedKeywords.join(', ')}]`);
      }
      parts.push(`[${String(c.hash).slice(0,8)}]`);
      return parts.join(' ');
  }).join('\n  ') || 'none'}

INJECTION STATUS
  Already in chat: ${skippedCount}
  Injected: ${st.injected?.length || 0} chunks

CHUNK FATES
${fatesSummary.join('\n\n') || '  none'}

TRACE LOG
${traceLines.join('\n') || '  none'}

QUERY (full)
  ${d.query?.replace(/\n/g, '\n  ') || 'empty'}
${'='.repeat(50)}`;

    return dump;
}

/**
 * Keep the report accessible when clipboard permissions or local HTTP prevent
 * automatic copying. A visible, read-only textarea also supports iOS selection.
 */
function showDiagnosticText(dump) {
    const body = document.querySelector('#vecthare_search_debug_modal .vecthare-search-debug-body');
    if (!body) return;
    let card = document.getElementById('vecthare_diagnostic_copy');
    if (!card) {
        card = document.createElement('div');
        card.id = 'vecthare_diagnostic_copy';
        card.className = 'vecthare-debug-card';
        card.innerHTML = `
            <div class="vecthare-debug-card-header">Copy diagnostic report</div>
            <div class="vecthare-debug-card-body">
                <p>Automatic copying is unavailable. Touch and hold the report below, then choose Copy.</p>
                <textarea class="vecthare-debug-diagnostic-text" aria-label="Diagnostic report" readonly rows="12"></textarea>
                <button type="button" class="vecthare-debug-expand-btn">Select report</button>
            </div>`;
        body.prepend(card);
        card.querySelector('button').addEventListener('click', () => {
            const field = card.querySelector('textarea');
            field.focus({ preventScroll: true });
            field.select();
            field.setSelectionRange(0, field.value.length);
        });
    }
    card.querySelector('textarea').value = dump;
    card.scrollIntoView?.({ block: 'nearest' });
}

/**
 * Copies diagnostic dump to clipboard
 */
async function copyDiagnosticDump() {
    if (!displayedDebug) {
        toastr.warning('No debug data available');
        return;
    }

    const dump = generateDiagnosticDump(displayedDebug);
    try {
        await navigator.clipboard.writeText(dump);
        document.getElementById('vecthare_diagnostic_copy')?.remove();
        toastr.success('Diagnostic dump copied to clipboard');
    } catch {
        showDiagnosticText(dump);
    }
}

// ============================================================================
// EVENT BINDING
// ============================================================================

// Track current history index for refreshing modal

function bindEvents() {
    // Close button
    $('#vecthare_search_debug_close').on('click', closeSearchDebugModal);

    // Copy diagnostic dump
    $('#vecthare_copy_diagnostic').on('click', copyDiagnosticDump);

    // Stop mousedown propagation (ST closes drawers on mousedown/touchstart)
    $('#vecthare_search_debug_modal').on('mousedown touchstart', function(e) {
        e.stopPropagation();
    });

    // Close on background click
    $('#vecthare_search_debug_modal').on('click', function(e) {
        if (e.target === this || e.target.classList.contains('vecthare-modal-overlay')) {
            closeSearchDebugModal();
        }
    });

    // History tabs - switch between past queries
    $('.vecthare-debug-history-tab').on('click', function() {
        const historyIndex = parseInt($(this).data('history-index'));
        if (displayedHistory[historyIndex]) {
            displayedDebug = displayedHistory[historyIndex];
            // Refresh the modal content
            const newHtml = createModalHtml(displayedDebug, historyIndex);
            $('#vecthare_search_debug_modal').replaceWith(newHtml);
            $('#vecthare_search_debug_modal').show();
            bindEvents();
            releaseFocus = bindModal(document.getElementById('vecthare_search_debug_modal'), closeSearchDebugModal, opener);
            document.querySelector(`.vecthare-debug-history-tab[data-history-index="${historyIndex}"]`)?.focus();
        }
    });

    // Query card expand/collapse
    $('#vecthare_query_header').on('click', function() {
        const $card = $(this).closest('.vecthare-debug-query-card');
        const $preview = $card.find('.vecthare-debug-query-preview');
        const $full = $card.find('.vecthare-debug-query-full');
        const $icon = $(this).find('.vecthare-debug-expand-icon');

        $preview.slideToggle(200);
        $full.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Verification card expand/collapse (shows actual injected text)
    $('#vecthare_verification_header').on('click', function() {
        const $card = $(this).closest('.vecthare-debug-verification');
        const $textWrapper = $card.find('.vecthare-verification-text-wrapper');
        const $icon = $(this).find('.vecthare-debug-expand-icon');

        $textWrapper.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Expandable chunks
    $('#vecthare_search_debug_modal').on('click', '.vecthare-debug-chunk-expandable', function(e) {
        // Don't trigger if clicking on a link or button inside
        if ($(e.target).is('a, button')) return;

        const $chunk = $(this);
        const $expanded = $chunk.find('.vecthare-debug-chunk-expanded');
        const $preview = $chunk.find('.vecthare-debug-chunk-text-preview');
        const $meta = $chunk.find('.vecthare-debug-chunk-meta');
        const $icon = $chunk.find('.vecthare-debug-chunk-expand-icon');

        $expanded.slideToggle(200);
        $preview.slideToggle(200);
        $meta.slideToggle(200);
        $icon.toggleClass('fa-chevron-down fa-chevron-up');
        $chunk.toggleClass('expanded');
    });

    // Stage tabs
    $('.vecthare-debug-stage-tab').on('click', function() {
        const stage = $(this).data('stage');
        $('.vecthare-debug-stage-tab').removeClass('active');
        $(this).addClass('active');

        const data = displayedDebug;
        if (data && data.stages[stage]) {
            $('#vecthare_debug_stage_content').html(
                renderStageChunks(data.stages[stage], stage, data)
            );
        }
    });

    // Toggle trace log
    $('#vecthare_toggle_trace').on('click', function() {
        $('#vecthare_trace_body').slideToggle();
        $(this).find('i').toggleClass('fa-chevron-down fa-chevron-up');
    });

    // Toggle chunk fates
    $('#vecthare_toggle_fates').on('click', function() {
        $('#vecthare_fates_body').slideToggle();
        $(this).find('i').toggleClass('fa-chevron-down fa-chevron-up');
    });
}
