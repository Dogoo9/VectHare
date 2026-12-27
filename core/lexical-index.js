import { tokenizeSimple, STOP_WORDS } from './bm25-scorer.js';

// Persist documents, rebuild postings once on cold load. Previous indexes
// serialized every term, posting and embedding on each incremental chat write.
const PREFIX = 'vecthare:lexical-index-v2:';
const LEGACY = 'vecthare:lexical-index:';
const SINGLE_USER = PREFIX + ':';
const CACHE_SIZE = 12;
const memoryIndexes = new Map();
let currentAccount = () => '';

/** '' = single-user ST, null = account lookup pending. Never adopt unowned data in multi-user mode. */
export function configureLexicalAccount(resolve) {
    currentAccount = resolve;
}

function scope() {
    const user = currentAccount();
    return user == null ? null : PREFIX + encodeURIComponent(user) + ':';
}

function storage() {
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

const dictionary = () => Object.create(null);
function emptyIndex() {
    return {
        version: 2, documentCount: 0, totalLength: 0,
        documentLengths: dictionary(), documentFrequencies: dictionary(),
        postings: dictionary(), documents: dictionary(),
    };
}

function remember(id, index, snapshot) {
    const entry = { index, snapshot };
    memoryIndexes.delete(id);
    memoryIndexes.set(id, entry);
    // Keep unsaved changes if a browser disabled storage or ran out of quota.
    if (memoryIndexes.size > CACHE_SIZE) {
        for (const [key, value] of memoryIndexes) {
            if (value.snapshot != null) {
                memoryIndexes.delete(key);
                break;
            }
        }
    }
    return index;
}

function readIndex(collectionId) {
    const prefix = scope();
    if (!prefix) return null;
    const suffix = encodeURIComponent(collectionId);
    const id = prefix + suffix;
    const cached = memoryIndexes.get(id);
    const persistent = storage();
    if (!persistent || cached?.snapshot === null) return cached?.index ?? null;
    let snapshot;
    try {
        // Compare the serialized value for cross-tab, purge and import changes.
        snapshot = persistent.getItem(id);
        if (snapshot == null && prefix === SINGLE_USER) snapshot = persistent.getItem(LEGACY + suffix);
        if (snapshot == null) {
            memoryIndexes.delete(id);
            return null;
        }
        if (cached?.snapshot === snapshot) return remember(id, cached.index, snapshot);
        const saved = JSON.parse(snapshot);
        const docs = saved.version === 1 ? Object.values(saved.documents) : saved.documents;
        if (!Array.isArray(docs)) throw new TypeError('Invalid document list');
        const index = emptyIndex();
        for (const doc of docs) addDocument(index, doc);
        return remember(id, index, snapshot);
    } catch (error) {
        console.warn('[LexicalIndex] Could not read index:', error);
        return snapshot == null ? cached?.index ?? null : remember(id, emptyIndex(), snapshot);
    }
}

// Pre-namespace bare IDs only belong to the original single-user default.
function bareAlias(collectionId) {
    const prefix = 'standard:transformers::';
    if (typeof collectionId !== 'string' || !collectionId.startsWith(prefix) || scope() !== SINGLE_USER) return null;
    try {
        const bare = decodeURIComponent(collectionId.slice(prefix.length));
        return bare && !bare.includes(':') ? bare : null;
    } catch {
        return null;
    }
}

export function loadLexicalIndex(collectionId, allowLegacyAlias = false) {
    const current = readIndex(collectionId);
    if (current) return current; // An intentional empty index suppresses any stale alias.
    const alias = allowLegacyAlias && bareAlias(collectionId);
    return (alias && readIndex(alias)) || emptyIndex();
}

/** Check actual storage identity, including duplicate/ambiguous hash lists. */
export function completeLexicalCoverage(collectionId, hashes) {
    const index = loadLexicalIndex(collectionId);
    if (!Array.isArray(hashes) || hashes.length !== index.documentCount) return false;
    const seen = new Set();
    for (const hash of hashes) {
        const key = String(hash);
        if (hash == null || seen.has(key) || !index.documents[key]?.text.trim()) return false;
        seen.add(key);
    }
    return true;
}

function save(collectionId, index) {
    const prefix = scope();
    if (!prefix) return;
    const suffix = encodeURIComponent(collectionId);
    const id = prefix + suffix;
    const persistent = storage();
    let snapshot = null;
    if (persistent) {
        try {
            const value = JSON.stringify({ version: 2, documents: Object.values(index.documents) });
            persistent.setItem(id, value);
            snapshot = value;
        } catch (error) {
            // Leaving an older copy available can resurrect deleted dialogue on reload.
            try { persistent.removeItem(id); } catch { /* storage blocked */ }
            if (memoryIndexes.get(id)?.snapshot !== null) {
                console.warn('[LexicalIndex] Storage unavailable. Keeping changes in memory.', error);
            }
        }
        if (prefix === SINGLE_USER) {
            try { persistent.removeItem(LEGACY + suffix); } catch { /* storage blocked */ }
        }
    }
    remember(id, index, snapshot);
}

function removeDocument(index, hash) {
    const id = String(hash);
    const doc = index.documents[id];
    if (!doc) return;
    // Update only terms present in this document, independent of corpus size.
    for (const term of new Set(tokenizeSimple(doc.text))) {
        delete index.postings[term][id];
        if (--index.documentFrequencies[term] === 0) {
            delete index.documentFrequencies[term];
            delete index.postings[term];
        }
    }
    index.totalLength -= index.documentLengths[id];
    delete index.documents[id];
    delete index.documentLengths[id];
    index.documentCount--;
}

function addDocument(index, item) {
    if (item?.hash == null) return;
    const id = String(item.hash);
    removeDocument(index, id);
    const text = typeof item.text === 'string' ? item.text : '';
    const tokens = tokenizeSimple(text);
    const document = { ...item, text };
    // Embeddings belong to the backend, and can dwarf even a long passage.
    delete document.vector;
    delete document.embedding;
    delete document.embeddings;
    index.documents[id] = document;
    index.documentLengths[id] = tokens.length;
    index.totalLength += tokens.length;
    index.documentCount++;
    for (const term of tokens) {
        const posting = index.postings[term] ??= dictionary();
        if (!posting[id]) index.documentFrequencies[term] = (index.documentFrequencies[term] || 0) + 1;
        posting[id] = (posting[id] || 0) + 1;
    }
}

export function indexLexicalItems(collectionId, items) {
    const index = loadLexicalIndex(collectionId);
    for (const item of items || []) addDocument(index, item);
    save(collectionId, index);
    return index;
}

export function deleteLexicalItems(collectionId, hashes) {
    const index = loadLexicalIndex(collectionId);
    for (const hash of hashes || []) removeDocument(index, hash);
    save(collectionId, index);
}

export function purgeLexicalIndex(collectionId) {
    const prefix = scope();
    if (!prefix) return;
    const suffix = encodeURIComponent(collectionId);
    const id = prefix + suffix;
    // A default-namespace lookup can also use a pre-namespace bare ID. Never
    // let such an alias revive a purged collection.
    const alias = bareAlias(collectionId);
    if (alias) purgeLexicalIndex(alias);
    memoryIndexes.delete(id);
    try {
        const persistent = storage();
        persistent?.removeItem(id);
        if (prefix === SINGLE_USER) persistent?.removeItem(LEGACY + suffix);
    } catch {
        remember(id, emptyIndex(), null);
    }
}

export function purgeAllLexicalIndexes() {
    const prefix = scope();
    if (!prefix) return;
    for (const id of memoryIndexes.keys()) {
        if (id.startsWith(prefix)) memoryIndexes.delete(id);
    }
    const persistent = storage();
    if (!persistent) return;
    for (let i = persistent.length - 1; i >= 0; i--) {
        const key = persistent.key(i);
        if (key?.startsWith(prefix) || (prefix === SINGLE_USER && key?.startsWith(LEGACY))) persistent.removeItem(key);
    }
}

const compare = (a, b) => b.score - a.score || a.id.localeCompare(b.id);

// Keep only the best candidates. The worst retained result sits at the root,
// so a low-scoring match needs one comparison and no metadata allocation.
function shortlist(scores, size) {
    const heap = [];
    for (const [id, score] of scores) {
        const row = { id, score };
        if (heap.length < size) {
            let i = heap.length;
            while (i && compare(heap[(i - 1) >> 1], row) < 0) {
                heap[i] = heap[(i - 1) >> 1];
                i = (i - 1) >> 1;
            }
            heap[i] = row;
        } else if (compare(row, heap[0]) < 0) {
            let i = 0;
            while (2 * i + 1 < size) {
                let child = 2 * i + 1;
                if (child + 1 < size && compare(heap[child], heap[child + 1]) < 0) child++;
                if (compare(row, heap[child]) >= 0) break;
                heap[i] = heap[child];
                i = child;
            }
            heap[i] = row;
        }
    }
    return heap;
}

/** Rerank the shortlist by ordered term pairs, rewarding phrases once per pair. */
function boostPhrases(rows, documents, words) {
    const pairs = new Set();
    for (let i = 1; i < words.length; i++) {
        const a = words[i - 1], b = words[i];
        if (a !== b && !STOP_WORDS.has(a) && !STOP_WORDS.has(b)) pairs.add(a + ' ' + b);
    }
    if (!pairs.size) return;
    const target = Math.min(3, pairs.size, new Set(words).size - 1);
    for (const row of rows) {
        const tokens = tokenizeSimple(documents[row.id].text);
        const found = new Set();
        for (let i = 1; i < tokens.length; i++) {
            const pair = tokens[i - 1] + ' ' + tokens[i];
            if (pairs.has(pair)) found.add(pair);
        }
        row.score *= 1 + 0.35 * Math.min(1, found.size / target);
    }
}

/** Generate lexical candidates independently of the dense ANN shortlist. */
export function searchLexicalIndex(collectionId, query, topK, options = {}) {
    const limit = Math.floor(Number(topK));
    if (!(limit > 0)) return [];
    const index = options.index ?? loadLexicalIndex(collectionId);
    if (!index.documentCount) return [];
    const words = tokenizeSimple(query);
    const queryTerms = [...new Set(words)];
    const k1 = Number(options.k1 ?? 1.5);
    const b = Number(options.b ?? 0.75);
    const averageLength = index.totalLength / index.documentCount || 1;
    const scores = new Map();
    const hasContent = queryTerms.some(term => !STOP_WORDS.has(term));
    for (const term of queryTerms) {
        const posting = index.postings[term];
        if (!posting) continue;
        const df = index.documentFrequencies[term];
        if (hasContent && STOP_WORDS.has(term) && df > index.documentCount * 0.1) continue;
        const idf = Math.log1p((index.documentCount - df + 0.5) / (df + 0.5));
        for (const id in posting) {
            const frequency = posting[id];
            const length = index.documentLengths[id];
            const score = idf * frequency * (k1 + 1) / (frequency + k1 * (1 - b + b * length / averageLength));
            scores.set(id, (scores.get(id) || 0) + score);
        }
    }
    const candidates = shortlist(scores, Math.max(limit, Math.min(limit * 4, 100)));
    if (candidates.length && words.length > 1) boostPhrases(candidates, index.documents, words);
    return candidates.sort(compare).slice(0, limit).map(({ id, score }) => {
        const metadata = { ...index.documents[id] };
        return { ...metadata, metadata, bm25Score: score };
    });
}
