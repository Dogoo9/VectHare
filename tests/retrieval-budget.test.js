import { describe, expect, it, vi } from 'vitest';
import {
    resolveRetrievalBudgets,
    selectFinalChunks,
} from '../core/retrieval-budget.js';

describe('retrieval budgets', () => {
    it('distinguishes candidate, reranker, and final limits', () => {
        expect(resolveRetrievalBudgets({ final_k: 5, candidate_k: 30, rerank_k: 12, candidate_k_max: 80 }))
            .toEqual({ finalK: 5, candidateK: 30, rerankK: 12, candidateKMax: 80 });
        expect(resolveRetrievalBudgets({ top_k: 5 }).candidateK).toBe(25);
        expect(resolveRetrievalBudgets({ top_k: 500 })).toMatchObject({
            finalK: 500,
            candidateK: 500,
            candidateKMax: 500,
        });
    });

    it('falls back safely when saved limits are not finite numbers', () => {
        expect(resolveRetrievalBudgets({
            final_k: 'invalid', top_k: '2', candidate_k_max: 'invalid', candidate_k: Infinity, rerank_k: NaN,
        })).toEqual({ finalK: 2, candidateK: 22, rerankK: 22, candidateKMax: 500 });
        expect(selectFinalChunks([{ score: 1 }], 0)).toEqual([]);
    });

    it('fills finalK from lower-ranked valid candidates after the score threshold', () => {
        const candidates = [
            { id: 'disabled', score: .99, disabled: true },
            { id: 'duplicate', score: .98, duplicate: true },
            { id: 'conditional', score: .97, conditionPasses: false },
            { id: 'below-threshold', score: .49 },
            { id: 'valid-1', score: .80 },
            { id: 'valid-2', score: .70 },
            { id: 'valid-3', score: .60 },
        ];
        const hardFiltered = candidates.filter(c => !c.disabled && !c.duplicate && c.conditionPasses !== false);
        const scored = hardFiltered.filter(c => c.score >= .5);

        expect(selectFinalChunks(scored, 3).map(c => c.id)).toEqual(['valid-1', 'valid-2', 'valid-3']);
    });

    it('never lets mandatory members expand the final output budget', () => {
        const rankedWithMandatoryMember = [
            { id: 'normal-1', score: .9 }, { id: 'normal-2', score: .8 },
            { id: 'mandatory', score: .1, forcedByGroup: 'group-a' },
        ];
        expect(selectFinalChunks(rankedWithMandatoryMember, 2)).toHaveLength(2);
    });

    it('prioritizes authoritative keyword hits over semantic score ties', () => {
        const candidates = [
            { id: 'semantic', score: 1 },
            { id: 'keyword', score: 1, keywordForceInjected: true },
        ];

        expect(selectFinalChunks(candidates, 1).map(c => c.id)).toEqual(['keyword']);
    });

    it('does not spend injection slots on duplicate backend rows', () => {
        const candidates = [
            { id: 'best', hash: 10, text: 'Useful context', collectionId: 'docs', score: .9 },
            { id: 'duplicate', hash: 10, text: 'Useful context', collectionId: 'docs', score: .8 },
            { id: 'next', hash: 11, text: 'Different context', collectionId: 'docs', score: .7 },
        ];

        expect(selectFinalChunks(candidates, 2).map(c => c.id)).toEqual(['best', 'next']);
    });

    it('keeps only the best version of an edited source chunk', () => {
        const candidates = [
            { id: 'edited', hash: 20, text: 'New text', collectionId: 'docs', score: .95, metadata: { chunkId: 3 } },
            { id: 'stale', hash: 19, text: 'Old text', collectionId: 'docs', score: .8, metadata: { chunkId: 3 } },
            { id: 'other', hash: 21, text: 'Another chunk', collectionId: 'docs', score: .7, metadata: { chunkId: 4 } },
        ];

        expect(selectFinalChunks(candidates, 2).map(c => c.id)).toEqual(['edited', 'other']);
    });
});

describe('cross-collection duplicates', () => {
    it('spends one slot on identical text held by two collections', () => {
        const candidates = [
            { id: 'first', hash: 1, text: 'Same  entry', collectionId: 'a', score: .9 },
            { id: 'copy', hash: 1, text: 'Same entry', collectionId: 'b', score: .8 },
            { id: 'other', hash: 2, text: 'Other', collectionId: 'b', score: .7 },
        ];
        expect(selectFinalChunks(candidates, 2).map(c => c.id)).toEqual(['first', 'other']);
    });
});

it('reports the exact duplicate, token budget and count decisions without changing selection', () => {
    const rows = [
        { collectionId: 'book', hash: 1, text: 'one', score: 1, metadata: { chunkId: 4 } },
        { collectionId: 'other', hash: 2, text: ' one ', score: .9 },
        { collectionId: 'book', hash: 3, text: 'old', score: .8, metadata: { chunkId: 4 } },
        { collectionId: 'book', hash: 4, text: 'too large', score: .7 },
        { collectionId: 'book', hash: 5, text: 'two', score: .6 },
        { collectionId: 'book', hash: 6, text: 'last', score: .5 },
    ];
    const onSkip = vi.fn();
    const selected = selectFinalChunks(rows, 2, { maxTokens: 2, onSkip });
    expect(selected).toEqual(selectFinalChunks(rows, 2, { maxTokens: 2 }));
    expect(onSkip.mock.calls.map(([chunk, reason]) => [chunk.hash, reason])).toEqual([
        [2, 'text'], [3, 'source'], [4, 'tokens'], [6, 'topK'],
    ]);
    expect(onSkip.mock.calls[0][2]).toContain('book #1');
});

it.each([[4, ['index']], [3, ['messageId', 'index']]])('captures the actual matching rules for message %i', (messageId, fields) => {
    const match = { collectionId: 'qdrant:model:book', hash: 1, text: 'first', metadata: { entryUid: 0, messageId: 3, index: 0 } };
    const skipped = { ...match, hash: 2, text: 'second', metadata: { entryUid: 6, messageId, index: 0 } };
    const onSkip = vi.fn();
    expect(selectFinalChunks([match, skipped], 5, { onSkip, rules: { dedup_index: true } })).toEqual([match]);
    expect(onSkip).toHaveBeenCalledWith(skipped, 'source', expect.any(String), { match, fields });
});

describe('configurable deduplication', () => {
    it.each([
        ['dedup_hash', { hash: 1 }],
        ['dedup_text', { text: ' first ' }],
        ['dedup_entry_uid', { metadata: { entryUid: '0' } }],
        ['dedup_chunk_id', { metadata: { chunkId: 3 } }],
        ['dedup_message_id', { metadata: { messageId: 4 } }],
    ])('can independently disable %s', (key, override) => {
        const first = { collectionId: 'book', hash: 1, text: 'first', metadata: { entryUid: 0, messageId: 4 } };
        if (key === 'dedup_chunk_id') first.metadata.chunkId = 3;
        const second = { collectionId: 'book', hash: 2, text: 'second', ...override };
        expect(selectFinalChunks([first, second], 2)).toEqual([first]);
        expect(selectFinalChunks([first, second], 2, { rules: { [key]: false } })).toEqual([first, second]);
    });

    it('scopes UIDs to the collection and ignores missing indexes', () => {
        const rows = ['a', 'b'].map(collectionId => ({ collectionId, metadata: { entryUid: 0, index: undefined } }));
        rows.push({ collectionId: 'a', metadata: { entryUid: 1, index: undefined } });
        expect(selectFinalChunks(rows, 3, { rules: { dedup_index: true } })).toEqual(rows);
    });
});
