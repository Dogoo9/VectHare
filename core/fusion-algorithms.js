/** Backend-independent fusion shared by search and the offline evaluation. */
export const DEFAULT_RRF_K = 60;

export const HEURISTIC_WEIGHTED_DEFAULTS = Object.freeze({
    bm25SaturationK: 3.0, vectorWeight: 0.55, textWeight: 0.45, signalThreshold: 0.01,
    dualSignalBonus: 0.08, dualRankBase: 0.95, dualRankWeight: 0.05,
    vectorOnlyWeight: 0.55, textOnlyWeight: 0.60, singleRankBase: 0.90,
    singleRankWeight: 0.10, fallbackWeight: 0.25,
});

const finite = value => Number.isFinite(Number(value)) ? Number(value) : 0;
// Stable ties preserve native rank when ST only exposes an inclusion floor.
const byScore = (a, b) => b.combinedScore - a.combinedScore;

// Hashes frequently cross the JSON/server boundary as strings. The same hash
// can only cast one vote in each list, even if the backend returns duplicates.
function collect(resultLists, k, saturation = 3) {
    const entries = new Map();
    const offset = Math.max(0, finite(k));
    for (const [listIndex, list] of resultLists.entries()) {
        if (!Array.isArray(list)) continue;
        const name = ['vector', 'text'][listIndex] ?? 'list' + listIndex;
        let rank = 0;
        for (const result of list) {
            if (result?.hash == null) continue;
            const key = String(result.hash);
            let entry = entries.get(key);
            if (entry?.ranks[name]) continue;
            if (!entry) {
                entry = {
                    result, ranks: {}, rawRrfScore: 0,
                    vectorScore: 0, textScore: 0,
                    normalizedVectorScore: 0, normalizedTextScore: 0,
                };
                entries.set(key, entry);
            }
            entry.ranks[name] = ++rank;
            entry.rawRrfScore += 1 / (offset + rank);
            if (listIndex === 0) {
                entry.vectorScore = finite(result.score);
                entry.normalizedVectorScore = Math.min(1, Math.max(0, entry.vectorScore));
            } else if (listIndex === 1) {
                entry.textScore = finite(result.bm25Score ?? result.score);
                const positive = Math.max(0, entry.textScore);
                entry.normalizedTextScore = positive / (positive + saturation) || 0;
            }
        }
    }
    return [...entries.values()];
}

/** Standard RRF is rank-only. Raw component scores must not reorder the list. */
export function reciprocalRankFusion(resultLists, k = DEFAULT_RRF_K) {
    const results = collect(resultLists, k);
    for (const entry of results) entry.rrfScore = entry.rawRrfScore;
    // Stable ties follow input ranking. Sorting equal scores by a storage ID
    // would make retrieval quality depend on unrelated ID naming conventions.
    return results.sort((a, b) => b.rawRrfScore - a.rawRrfScore);
}

/** Confidence-weighted hybrid score, with a bounded rank adjustment. */
export function heuristicWeightedFusion(resultLists, k = DEFAULT_RRF_K, options = {}) {
    const config = { ...HEURISTIC_WEIGHTED_DEFAULTS, ...options };
    const results = collect(resultLists, k, config.bm25SaturationK);
    const maxRrf = results.reduce((max, row) => Math.max(max, row.rawRrfScore), 0);
    for (const entry of results) {
        const rankFactor = maxRrf ? entry.rawRrfScore / maxRrf : 0;
        const vector = entry.normalizedVectorScore;
        const text = entry.normalizedTextScore;
        const hasVector = vector > config.signalThreshold;
        const hasText = text > config.signalThreshold;
        if (hasVector && hasText) {
            const combined = vector * config.vectorWeight + text * config.textWeight;
            const bonus = 1 + Math.min(vector, text) * config.dualSignalBonus;
            entry.combinedScore = combined * bonus * (config.dualRankBase + config.dualRankWeight * rankFactor);
        } else if (hasVector) {
            entry.combinedScore = vector * config.vectorOnlyWeight * (config.singleRankBase + config.singleRankWeight * rankFactor);
        } else if (hasText) {
            entry.combinedScore = text * config.textOnlyWeight * (config.singleRankBase + config.singleRankWeight * rankFactor);
        } else {
            entry.combinedScore = rankFactor * config.fallbackWeight;
        }
        entry.combinedScore = Math.min(1, Math.max(0, entry.combinedScore));
    }
    return results.sort(byScore);
}

/** Query-independent scaling keeps single-result and flat-score batches useful. */
export function weightedCombination(vectorResults, textResults, alpha = 0.5, beta = 0.5) {
    const results = collect([vectorResults, textResults], DEFAULT_RRF_K);
    for (const entry of results) {
        const { hash, text, metadata } = entry.result;
        entry.hash = hash;
        entry.text = text;
        entry.metadata = metadata;
        // Preserve the weighted API's bounded display fields.
        entry.rawVectorScore = entry.vectorScore;
        entry.rawTextScore = entry.textScore;
        entry.vectorScore = entry.normalizedVectorScore;
        entry.textScore = entry.normalizedTextScore;
        entry.combinedScore = alpha * entry.normalizedVectorScore + beta * entry.normalizedTextScore;
    }
    return results.sort(byScore);
}
