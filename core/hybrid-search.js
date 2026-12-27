/**
 * ============================================================================
 * HYBRID SEARCH MODULE
 * ============================================================================
 * True hybrid search combining dense vector similarity with full-text (BM25)
 * search using Reciprocal Rank Fusion (RRF) or weighted linear combination.
 *
 * Supports both native backend hybrid search (Qdrant) and client-side
 * fusion for backends without native support (Standard).
 *
 * @version 1.0.0
 * ============================================================================
 */

import { getBackend } from '../backends/backend-manager.js';
import { extractChatKeywords } from './keyword-boost.js';
import { createBM25Scorer, tokenize } from './bm25-scorer.js';
import { loadLexicalIndex, searchLexicalIndex } from './lexical-index.js';
import { collectionStorageKey, storageSettings } from './collection-portability.js';

import { DEFAULT_RRF_K, HEURISTIC_WEIGHTED_DEFAULTS, heuristicWeightedFusion, reciprocalRankFusion, weightedCombination } from './fusion-algorithms.js';
import { logger } from '../utils/logger.js';
export { DEFAULT_RRF_K, HEURISTIC_WEIGHTED_DEFAULTS, heuristicWeightedFusion, reciprocalRankFusion, weightedCombination };

function getHeuristicSettings(settings) {
    const result = {};
    for (const key of Object.keys(HEURISTIC_WEIGHTED_DEFAULTS)) {
        const settingKey = `hybrid_heuristic_${key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}`;
        if (settings[settingKey] !== undefined) result[key] = Number(settings[settingKey]);
    }
    return result;
}

// Both single and batched client fusion must use the same candidate budget.
export function hybridCandidateLimit(topK) {
    return Math.max(topK, Math.min(topK * 3, 100));
}

export function usesNativeHybrid(backend, settings, queryVector = null, fusionMethod = settings.hybrid_fusion_method || 'heuristic_weighted') {
    return Boolean(!queryVector && settings.hybrid_native_prefer !== false &&
        fusionMethod !== 'heuristic_weighted' && backend.supportsHybridSearch?.());
}

/**
 * Perform hybrid search combining vector and full-text results
 *
 * @param {string} collectionId - Collection to search
 * @param {string} searchText - Query text
 * @param {number} topK - Number of results to return
 * @param {object} settings - VectHare settings
 * @param {object} options - Hybrid search options
 * @returns {Promise<{hashes: number[], metadata: object[]}>}
 */
export async function hybridSearch(collectionId, searchText, topK, settings, options = {}) {
    settings = storageSettings(settings);
    const { denseResults } = options;
    settings.embedding_signal?.throwIfAborted();
    const backend = denseResults === undefined ? await getBackend(settings) : null;

    const {
        fusionMethod = settings.hybrid_fusion_method || 'heuristic_weighted',
        vectorWeight = settings.hybrid_vector_weight ?? 0.5,
        textWeight = settings.hybrid_text_weight ?? 0.5,
        rrfK = settings.hybrid_rrf_k ?? DEFAULT_RRF_K,
        heuristicSettings = getHeuristicSettings(settings),
        queryVector = null
    } = options;

    // Check if backend supports native hybrid search and user prefers it
    const rankOffset = Math.max(0, Number.isFinite(Number(rrfK)) ? Number(rrfK) : DEFAULT_RRF_K);
    if (backend && usesNativeHybrid(backend, settings, queryVector, fusionMethod)) {
        logger.debug(`[HybridSearch] Using native hybrid search (${backend.constructor.name})`);
        try {
            return await backend.hybridQuery(collectionId, searchText, topK, settings, {
                vectorWeight,
                textWeight,
                fusionMethod,
                rrfK: rankOffset,
                keywords: settings.keyword_extraction_level === 'off'
                    ? []
                    : extractChatKeywords(searchText, { settings }).map(keyword => keyword.text),
            });
        } catch (error) {
            if (error?.name === 'AbortError' || settings.embedding_signal?.aborted) throw error;
            console.warn(`[HybridSearch] Native hybrid failed, falling back to client-side:`, error.message);
            // Fall through to client-side fusion
        }
    }

    // Client-side fusion for backends without native support
    logger.debug(`[HybridSearch] Using client-side ${fusionMethod.toUpperCase()} fusion`);
    return clientSideHybridSearch(
        backend,
        collectionId,
        searchText,
        topK,
        settings,
        { fusionMethod, vectorWeight, textWeight, rrfK: rankOffset, heuristicSettings, queryVector, denseResults }
    );
}

/**
 * Client-side hybrid search using dual queries + fusion
 *
 * @param {object} backend - Vector backend instance
 * @param {string} collectionId - Collection to search
 * @param {string} searchText - Query text
 * @param {number} topK - Number of results to return
 * @param {object} settings - VectHare settings
 * @param {object} options - Fusion options
 * @returns {Promise<{hashes: number[], metadata: object[]}>}
 */
async function clientSideHybridSearch(backend, collectionId, searchText, topK, settings, options) {
    const {
        fusionMethod,
        vectorWeight,
        textWeight,
        rrfK,
        queryVector,
        heuristicSettings
    } = options;

    const expandedTopK = hybridCandidateLimit(topK);
    let vectorResults = options.denseResults;
    let vectorError = null;
    try {
        if (vectorResults === undefined) {
            vectorResults = await backend.queryCollection(collectionId, searchText, expandedTopK, settings, queryVector);
        }
        settings.embedding_signal?.throwIfAborted();
        if (vectorResults?.error) throw new Error(vectorResults.error);
    } catch (error) {
        if (queryVector || error?.name === 'AbortError' || settings.embedding_signal?.aborted) throw error;
        vectorError = error;
        vectorResults = null;
    }
    if (!Array.isArray(vectorResults?.metadata)) vectorResults = { hashes: [], metadata: [] };

    // Lexical candidates come from the complete collection index, independently
    // of which documents the dense ANN generator happened to return.
    const lexicalId = collectionStorageKey(collectionId, settings);
    const scoring = { k1: settings.bm25_k1 ?? 1.5, b: settings.bm25_b ?? 0.75 };
    const lexical = loadLexicalIndex(lexicalId, !settings.collection_locator);
    const dense = vectorResultsToRanked(vectorResults);
    const bm25Results = lexical.documentCount
        ? searchLexicalIndex(lexicalId, searchText, expandedTopK, { ...scoring, index: lexical })
        : performBM25Search(dense, searchText, scoring);

    // A populated browser index can sustain lexical fallback. A fresh browser
    // must see the inference error rather than an empty successful search.
    if (vectorError && bm25Results.length === 0) throw vectorError;

    // Fuse results
    let fusedResults;
    if (fusionMethod === 'rrf') {
        logger.debug(`[HybridSearch] Applying RRF fusion (k=${rrfK})...`);
        fusedResults = reciprocalRankFusion(
            [dense, bm25Results],
            rrfK
        );
    } else if (fusionMethod === 'heuristic_weighted') {
        logger.debug('[HybridSearch] Applying legacy heuristic-weighted fusion...');
        fusedResults = heuristicWeightedFusion(
            [dense, bm25Results],
            rrfK,
            heuristicSettings
        );
    } else if (fusionMethod === 'weighted') {
        logger.debug(`[HybridSearch] Applying weighted fusion (α=${vectorWeight}, β=${textWeight})...`);
        fusedResults = weightedCombination(
            dense,
            bm25Results,
            vectorWeight,
            textWeight
        );
    } else {
        throw new Error(`Unsupported hybrid fusion method: ${fusionMethod}`);
    }

    // Return top K fused results
    const topResults = fusedResults.slice(0, topK);
    // Scale rank scores against two first-place votes for ST's 0–1 threshold.
    // Raw RRF remains available for diagnostics and ordering is unchanged.
    const finalScore = result => {
        const fused = fusionMethod === 'rrf'
            ? result.rawRrfScore * (rrfK + 1) / 2 : result.combinedScore;
        // Some native ST endpoints supply ranks and the threshold they
        // already applied, with no similarity score. Attenuating that floor
        // would discard every match at the downstream threshold.
        if (result.ranks.vector && result.result.metadata?.scoreUnavailable) {
            const floor = result.normalizedVectorScore;
            return result.ranks.text ? Math.max(floor, fused) : floor;
        }
        return fused;
    };

    logger.debug(`[HybridSearch] Returning ${topResults.length} fused results`);
    return {
        hashes: topResults.map(r => r.result?.hash ?? r.hash),
        metadata: topResults.map(r => ({
            ...(r.result?.metadata || r.metadata || {}),
            text: r.result?.text ?? r.text,
            hash: r.result?.hash ?? r.hash,
            score: finalScore(r) ?? 0,
            vectorScore: r.normalizedVectorScore,
            textScore: r.normalizedTextScore,
            normalizedVectorScore: r.normalizedVectorScore,
            normalizedTextScore: r.normalizedTextScore,
            vectorRank: r.ranks?.vector,
            textRank: r.ranks?.text,
            fusionMethod: fusionMethod,
            hybridSearch: true,
            explain: {
                retrieval: 'hybrid',
                rawRrfScore: r.rawRrfScore,
                fusionMethod,
                vectorScore: r.rawVectorScore ?? r.vectorScore,
                textScore: r.rawTextScore ?? r.textScore,
                vectorRank: r.ranks?.vector,
                textRank: r.ranks?.text,
                normalizedVectorScore: r.normalizedVectorScore,
                normalizedTextScore: r.normalizedTextScore,
                finalScore: finalScore(r) ?? 0
            }
        }))
    };
}

/**
 * Perform BM25 search on a result set
 *
 * @param {Array} results - Results to score [{hash, text, ...}]
 * @param {string} query - Search query
 * @param {object} options - BM25 options
 * @returns {Array} Results sorted by BM25 score
 */
function performBM25Search(results, query, options = {}) {
    if (!results || results.length === 0) return [];
    const terms = tokenize(query, options);
    if (!terms.length) return [];
    const scorer = createBM25Scorer(results, { ...options, fieldBoosting: true });
    // Do not award a second rank vote to dense hits with zero term matches.
    return results.map((row, i) => ({ ...row, bm25Score: scorer.scoreDocument(terms, i) }))
        .filter(row => row.bm25Score > 0)
        .sort((a, b) => b.bm25Score - a.bm25Score);
}

/**
 * Convert vector results to ranked format for RRF
 */
function vectorResultsToRanked(vectorResults) {
    return vectorResults.metadata.map((meta, idx) => ({
        hash: vectorResults.hashes?.[idx] ?? meta?.hash,
        score: meta?.score ?? 0,
        text: meta?.text ?? '',
        title: meta?.title ?? meta?.entryName,
        tags: meta?.tags ?? meta?.keywords,
        metadata: meta,
    }));
}
