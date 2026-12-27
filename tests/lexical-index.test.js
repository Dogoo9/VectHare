import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    deleteLexicalItems,
    configureLexicalAccount,
    completeLexicalCoverage,
    purgeLexicalIndex,
    indexLexicalItems,
    loadLexicalIndex,
    purgeAllLexicalIndexes,
    searchLexicalIndex,
} from '../core/lexical-index.js';

describe('collection lexical index', () => {
    beforeEach(() => purgeAllLexicalIndexes());
    afterEach(() => {
        purgeAllLexicalIndexes();
        vi.unstubAllGlobals();
    });

    it('scores terms that collide with Object prototype properties without mutating them', () => {
        indexLexicalItems('prototype-terms', [
            { hash: 1, text: 'constructor constructor __proto__' },
            { hash: 2, text: 'constructor castle' },
        ]);

        const index = loadLexicalIndex('prototype-terms');
        expect(index.documentFrequencies.constructor).toBe(2);
        expect(index.postings.constructor['1']).toBe(2);
        const matches = searchLexicalIndex('prototype-terms', 'constructor', 10);
        expect(matches.map(result => result.hash)).toEqual([1, 2]);
        expect(matches.every(result => Number.isFinite(result.bm25Score))).toBe(true);
        expect(searchLexicalIndex('prototype-terms', '__proto__', 10).map(result => result.hash)).toEqual([1]);
        expect(Object.hasOwn(Object, '1')).toBe(false);
        expect(Object.hasOwn(Object.prototype, '1')).toBe(false);
    });

    it('adds, replaces, and deletes hashes that collide with Object prototype properties', () => {
        indexLexicalItems('prototype-hashes', [
            { hash: '__proto__', text: 'castle' },
            { hash: 'constructor', text: 'castle' },
        ]);
        expect(loadLexicalIndex('prototype-hashes').documentCount).toBe(2);
        expect(searchLexicalIndex('prototype-hashes', 'castle', 10).map(result => result.hash))
            .toEqual(['__proto__', 'constructor']);

        indexLexicalItems('prototype-hashes', [{ hash: '__proto__', text: 'tower' }]);
        expect(searchLexicalIndex('prototype-hashes', 'castle', 10).map(result => result.hash)).toEqual(['constructor']);
        deleteLexicalItems('prototype-hashes', ['__proto__', 'constructor']);
        expect(loadLexicalIndex('prototype-hashes').documentCount).toBe(0);
        expect(searchLexicalIndex('prototype-hashes', 'tower', 10)).toEqual([]);
    });

    it('handles prototype-named terms and hashes after loading a persisted index', () => {
        const entries = new Map();
        vi.stubGlobal('localStorage', {
            getItem: key => entries.get(key) ?? null,
            setItem: (key, value) => entries.set(key, value),
            removeItem: key => entries.delete(key),
            key: index => [...entries.keys()][index],
            get length() { return entries.size; },
        });
        indexLexicalItems('persisted', [{ hash: 1, text: 'castle' }]);
        // Persisted and warm-cache operations must handle the same dictionary keys.
        indexLexicalItems('persisted', [{ hash: '__proto__', text: 'constructor' }]);
        expect(loadLexicalIndex('persisted').documentCount).toBe(2);
        expect(searchLexicalIndex('persisted', 'constructor', 10)).toMatchObject([
            { hash: '__proto__', text: 'constructor' },
        ]);
        deleteLexicalItems('persisted', ['__proto__']);
        expect(searchLexicalIndex('persisted', 'constructor', 10)).toEqual([]);
        expect(loadLexicalIndex('persisted').documentCount).toBe(1);
    });

    it('persists corpus statistics and retrieves outside a dense candidate set', () => {
        indexLexicalItems('books', [
            { hash: 1, text: 'common words' },
            { hash: 2, text: 'rare albatross albatross' },
        ]);

        const index = loadLexicalIndex('books');
        expect(index.documentCount).toBe(2);
        expect(index.documentLengths['2']).toBe(3);
        expect(index.documentFrequencies.albatross).toBe(1);
        expect(index.postings.albatross['2']).toBe(2);
        expect(searchLexicalIndex('books', 'albatross', 10).map(result => result.hash)).toEqual([2]);
    });

    it('replaces postings on update and reflects deletion immediately', () => {
        indexLexicalItems('live', [{ hash: 1, text: 'before' }, { hash: 2, text: 'remove me' }]);
        indexLexicalItems('live', [{ hash: 1, text: 'after' }]);
        expect(searchLexicalIndex('live', 'before', 10)).toEqual([]);
        expect(searchLexicalIndex('live', 'after', 10)[0].hash).toBe(1);

        deleteLexicalItems('live', [2]);
        expect(searchLexicalIndex('live', 'remove', 10)).toEqual([]);
        expect(loadLexicalIndex('live').documentCount).toBe(1);
    });

    it('orders tied lexical scores deterministically by hash', () => {
        indexLexicalItems('ties', [
            { hash: 30, text: 'equal' },
            { hash: 10, text: 'equal' },
            { hash: 20, text: 'equal' },
        ]);
        expect(searchLexicalIndex('ties', 'equal', 10).map(result => result.hash)).toEqual([10, 20, 30]);
    });
});

describe('lexical persistence and search quality', () => {
    let data;
    beforeEach(() => {
        data = new Map();
        vi.stubGlobal('localStorage', {
            getItem: key => data.get(key) ?? null,
            setItem: (key, value) => data.set(key, value),
            removeItem: key => data.delete(key),
            key: i => [...data.keys()][i],
            get length() { return data.size; },
        });
    });
    afterEach(() => {
        purgeAllLexicalIndexes();
        configureLexicalAccount(() => '');
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('reuses postings on warm reads, invalidates on external edits and never serializes dense vectors', () => {
        const first = indexLexicalItems('warm', [{ hash: 1, text: 'sapphire', vector: [0.1, 0.2] }]);
        expect(loadLexicalIndex('warm')).toBe(first);
        const [key, value] = [...data.entries()][0];
        expect(value).not.toMatch(/vector|postings/);
        data.set(key, value.replace('sapphire', 'obsidian'));
        expect(searchLexicalIndex('warm', 'obsidian', 1)[0].hash).toBe(1);
        expect(searchLexicalIndex('warm', 'sapphire', 1)).toEqual([]);
        data.clear();
        expect(loadLexicalIndex('warm').documentCount).toBe(0);
    });

    it('rebuilds old vocabulary from documents, isolates per-account snapshots and purges only the selected user', () => {
        const oldKey = 'vecthare:lexical-index:legacy';
        data.set(oldKey, JSON.stringify({ version: 1, documents: {
            constructor: { hash: 'constructor', text: 'Ключ' },
        } }));
        let user = 'alice';
        configureLexicalAccount(() => user);
        expect(loadLexicalIndex('legacy').documentCount).toBe(0);
        indexLexicalItems('legacy', [{ hash: 2, text: 'ruby' }]);
        user = 'bob';
        expect(loadLexicalIndex('legacy').documentCount).toBe(0);
        indexLexicalItems('legacy', [{ hash: 3, text: 'opal' }]);
        user = null;
        expect(loadLexicalIndex('legacy').documentCount).toBe(0);
        expect(data.size).toBe(3);
        user = 'alice';
        expect(searchLexicalIndex('legacy', 'ruby', 1)[0].hash).toBe(2);
        purgeAllLexicalIndexes();
        user = 'bob';
        expect(searchLexicalIndex('legacy', 'opal', 1)[0].hash).toBe(3);
        purgeLexicalIndex('legacy');
        user = '';
        expect(searchLexicalIndex('legacy', 'ключ', 1)[0].hash).toBe('constructor');
        indexLexicalItems('legacy', [{ hash: 2, text: 'silver' }]);
        expect(data.has(oldKey)).toBe(false);
        expect(loadLexicalIndex('legacy').documentCount).toBe(2);
    });

    it('keeps replacements and deletions authoritative when quota prevents a write', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        indexLexicalItems('quota', [{ hash: 1, text: 'old' }, { hash: 2, text: 'past' }]);
        localStorage.setItem = () => { throw new Error('quota'); };
        indexLexicalItems('quota', [{ hash: 1, text: 'current' }]);
        expect(searchLexicalIndex('quota', 'old', 1)).toEqual([]);
        expect(searchLexicalIndex('quota', 'current', 1)[0].hash).toBe(1);
        deleteLexicalItems('quota', [2]);
        expect(searchLexicalIndex('quota', 'past', 1)).toEqual([]);
        expect(data.size).toBe(0);
        purgeLexicalIndex('quota');
        expect(loadLexicalIndex('quota').documentCount).toBe(0);
    });

    it('rejects duplicate coverage and keeps lengths exact across edits', () => {
        indexLexicalItems('coverage', [{ hash: 1, text: 'brass key' }, { hash: 2, text: 'compass' }]);
        expect(completeLexicalCoverage('coverage', [1, '1'])).toBe(false);
        expect(completeLexicalCoverage('coverage', ['1', 2])).toBe(true);
        indexLexicalItems('coverage', [{ hash: '1', text: 'jade' }]);
        expect(loadLexicalIndex('coverage').totalLength).toBe(2);
        deleteLexicalItems('coverage', ['2']);
        expect(loadLexicalIndex('coverage').totalLength).toBe(1);
    });

    it('selects the same best scores as exhaustive sorting across ties', () => {
        const items = Array.from({ length: 400 }, (_, n) => ({
            hash: n, text: 'compass '.repeat(1 + n % 11) + 'desk '.repeat(n % 13),
        }));
        indexLexicalItems('heap', items);
        const full = searchLexicalIndex('heap', 'compass', items.length);
        expect(searchLexicalIndex('heap', 'compass', 5)).toEqual(full.slice(0, 5));
        expect(searchLexicalIndex('heap', 'compass', 110)).toEqual(full.slice(0, 110));
        expect(searchLexicalIndex('heap', 'compass', 0)).toEqual([]);
    });

    it('prioritizes ordered phrases without overcounting repeated query terms', () => {
        indexLexicalItems('phrase', [
            { hash: 1, text: 'Rose returned in winter.' },
            { hash: 2, text: 'Find the winter rose.' },
        ]);
        const hits = text => searchLexicalIndex('phrase', text, 2);
        expect(hits('winter rose').map(row => row.hash)).toEqual([2, 1]);
        expect(hits('winter rose winter rose')[0]).toEqual(hits('winter rose')[0]);
    });
});

it('keeps a stale bare index from reviving a deleted collection', () => {
    const id = 'standard:transformers::sample';
    indexLexicalItems('sample', [{ hash: 1, text: 'stale' }]);
    expect(loadLexicalIndex(id, true).documentCount).toBe(1);
    deleteLexicalItems(id, [1]);
    expect(loadLexicalIndex(id, true).documentCount).toBe(0);
    purgeLexicalIndex(id);
    expect(loadLexicalIndex(id, true).documentCount).toBe(0);
});
