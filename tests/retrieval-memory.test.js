import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMultipleCollections, insertVectorItems, setExtensionPrompt, context, prompts } = vi.hoisted(() => ({
    queryMultipleCollections: vi.fn(),
    insertVectorItems: vi.fn(),
    setExtensionPrompt: vi.fn(),
    context: { chat: [], name2: 'Alice', characterId: 0, characters: [{ avatar: 'alice.png' }] },
    prompts: {},
}));

vi.mock('../backends/backend-manager.js', () => ({ isBackendAvailable: vi.fn(() => true) }));
vi.mock('../core/../../../../../script.js', () => ({
    getCurrentChatId: vi.fn(() => 'chat-1'), is_send_press: false, chat_metadata: { integrity: 'uuid-1' },
    setExtensionPrompt: (tag, value, position, depth) => {
        prompts[tag] = { value, position, depth };
        setExtensionPrompt(tag, value, position, depth);
    },
    extension_prompts: prompts, extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1 },
    substituteParams: value => value, getRequestHeaders: vi.fn(() => ({})), saveSettingsDebounced: vi.fn(),
}));
vi.mock('../core/../../../../extensions.js', () => ({
    extension_settings: { vecthare: { collections: { lore: { alwaysActive: true } }, vecthare_collection_registry: ['lore'] } },
    getContext: () => context,
}));
vi.mock('../core/../../../../utils.js', () => ({
    getStringHash: value => [...String(value)].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) | 0, 7),
    waitUntilCondition: vi.fn(), onlyUnique: vi.fn(),
}));
vi.mock('../core/core-vector-api.js', () => ({
    getSavedHashes: vi.fn(async () => []), insertVectorItems, queryMultipleCollections,
    queryActiveCollections: vi.fn(), deleteVectorItems: vi.fn(), purgeVectorIndex: vi.fn(),
}));

import { getStringHash } from '../core/../../../../utils.js';
import { extension_settings } from '../core/../../../../extensions.js';
import * as searchDebug from '../ui/search-debug.js';
import { selectFinalChunks } from '../core/retrieval-budget.js';
import {
    buildKeywordScanText, buildSearchQueries, getChatCollectionId, markMemoryKeywordMatches, queryAndMergeCollections,
    invalidateChat, rearrangeChat, readSummaryKeywordText, readSummaryMemory, resetStickyLore, selectRecallChunks, synchronizeChat,
} from '../core/chat-vectorization.js';

const base = { position: 0, depth: 2, top_k: 2, score_threshold: 0, deduplication_depth: 0, keyword_extraction_level: 'off' };
const hit = (hash, score) => ({ text: `Lore ${hash}`, score });
const lore = rows => ({ lore: { hashes: rows.map(r => r[0]), metadata: rows.map(([hash, score]) => hit(hash, score)) } });
const turn = (user, reply) => [{ is_user: true, mes: user }, { is_user: false, mes: reply }];
const generate = (settings = base) => rearrangeChat(context.chat.filter(m => !m.is_system), settings, 'normal');

beforeEach(() => {
    vi.clearAllMocks();
    resetStickyLore();
    for (const key of Object.keys(prompts)) delete prompts[key];
    globalThis.window = {};
    globalThis.toastr = { error: vi.fn() };
    context.chat = [...turn('first', 'reply one'), { is_user: true, mes: 'second' }];
});

describe('search queries', () => {
    it('searches the user message and only the end of the latest reply', () => {
        expect(buildSearchQueries([...turn('old', 'x'.repeat(10) + 'tail'), { is_user: true, mes: 'now', extra: {} }], { query_tail_chars: 4 }))
            .toEqual(['now', 'tail']);
    });

    it('works when one side is missing and ignores hidden messages', () => {
        expect(buildSearchQueries([{ is_user: false, mes: 'greeting' }, { is_user: true, is_system: true, mes: 'hidden' }], {})).toEqual(['greeting']);
    });

    it('scans only recent messages for keywords', () => {
        expect(buildKeywordScanText([{ mes: 'a' }, { mes: 'b' }, { mes: 'c' }], { keyword_scan_messages: 2 })).toBe('b\nc');
        expect(buildKeywordScanText([{ mes: 'a' }], { keyword_scan_messages: 0 })).toBe('');
    });

    it('keeps the best score per chunk and survives one failed search', async () => {
        queryMultipleCollections.mockResolvedValueOnce(lore([[1, 0.2], [2, 0.8]])).mockResolvedValueOnce(lore([[1, 0.9]]));
        const merged = await queryAndMergeCollections(['lore'], ['a', 'b'], { top_k: 5 }, [], { trace: [], chunkFates: {} });
        expect(merged.map(c => [c.hash, c.score])).toEqual([[1, 0.9], [2, 0.8]]);

        queryMultipleCollections.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(lore([[3, 0.5]]));
        const partial = await queryAndMergeCollections(['lore'], ['a', 'b'], { top_k: 5 }, [], { trace: [], chunkFates: {} });
        expect(partial.map(c => c.hash)).toEqual([3]);
    });
});

describe('sticky lore', () => {
    it('reinjects identical sorted text until history is rewritten', async () => {
        const settings = { ...base, top_k: 3 };
        queryMultipleCollections.mockResolvedValue(lore([[2, 0.9], [1, 0.8]]));
        await generate(settings);
        const first = prompts['3_vecthare'].value;
        expect(first.indexOf('Lore 1')).toBeLessThan(first.indexOf('Lore 2'));

        queryMultipleCollections.mockResolvedValue(lore([[3, 0.99], [1, 0.8]]));
        context.chat.push({ is_user: false, mes: 'reply two' }, { is_user: true, mes: 'third' });
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe(first);
        expect(prompts['3_vecthare_delta']).toMatchObject({ value: 'Lore 3', position: 1, depth: 0 });

        context.chat[0].is_system = true;
        await generate(settings);
        expect(prompts['3_vecthare'].value).toContain('Lore 3');
        expect(prompts['3_vecthare_delta'].value).toBe('');
    });

    it('counts the cached block towards Top K and makes room for a new exact match', async () => {
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.9], [2, 0.8]]));
        await generate();
        queryMultipleCollections.mockResolvedValue(lore([[3, 0.99], [4, 0.98]]));
        await generate();
        expect(prompts['3_vecthare'].value).toContain('Lore 1');
        expect(prompts['3_vecthare'].value).toContain('Lore 2');
        expect(prompts['3_vecthare_delta'].value).toBe('');

        queryMultipleCollections.mockResolvedValue({ lore: { hashes: [3, 4], metadata: [
            { ...hit(3, 0.1), keywords: ['second'] }, hit(4, 0.98),
        ] } });
        await generate();
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        expect(prompts['3_vecthare_delta'].value).toBe('Lore 3');
    });

    it('shares the lore token budget between cached and new entries', async () => {
        const settings = { ...base, lore_max_tokens: 3 };
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.9]]));
        await generate(settings);
        queryMultipleCollections.mockResolvedValue(lore([[2, 0.95]]));
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        expect(prompts['3_vecthare_delta'].value).toBe('');
    });

    it('clears every old position and World Info block even on a quiet turn', async () => {
        prompts['3_vecthare_pos12'] = { value: 'old' };
        prompts['3_vecthare'] = { value: 'old' };
        prompts.vecthare_world_info = { value: 'old' };
        prompts.unrelated = { value: 'keep' };
        await rearrangeChat(context.chat, base, 'quiet');
        expect(prompts['3_vecthare_pos12'].value).toBe('');
        expect(prompts['3_vecthare'].value).toBe('');
        expect(prompts.vecthare_world_info.value).toBe('');
        expect(prompts.unrelated.value).toBe('keep');
    });

    it('does not age on regenerate but refreshes after the turn limit', async () => {
        const settings = { ...base, sticky_max_age_turns: 1 };
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.9]]));
        await generate(settings);
        queryMultipleCollections.mockResolvedValue(lore([[2, 0.9]]));
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        context.chat.push({ is_user: false, mes: 'reply two' }, { is_user: true, mes: 'third' });
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe('Lore 2');
    });

    it('keeps injecting the set when a search returns nothing, and never caches an empty pick', async () => {
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.9]]));
        await generate();
        queryMultipleCollections.mockResolvedValue(lore([]));
        await generate();
        expect(prompts['3_vecthare'].value).toBe('Lore 1');

        resetStickyLore();
        await generate();
        queryMultipleCollections.mockResolvedValue(lore([[2, 0.9]]));
        await generate();
        expect(prompts['3_vecthare'].value).toBe('Lore 2');
    });
});

describe('chat recall', () => {
    const ghost = (mes, is_user = false) => ({ mes, is_user, is_system: true, extra: { sc_ghosted: true } });

    it('recalls only live hidden messages within its limits', () => {
        context.chat = [ghost('old fact'), { mes: 'user hid this', is_system: true }, ghost('long'.repeat(50)), { mes: 'visible' }];
        const chunks = ['old fact', 'user hid this', 'long'.repeat(50), 'visible', 'swiped away']
            .map((text, i) => ({ hash: getStringHash(text), text: `stored [KEYWORDS: x] ${text}`, score: 1 - i / 10 }));
        const picked = selectRecallChunks(chunks, [{ mes: 'visible' }], { chat_recall_k: 2, chat_recall_max_chars: 100 });
        expect(picked.map(c => c.text)).toEqual(['[Recalled from earlier in this chat — message 0]\nold fact']);
    });

    it('queries this chat without metadata and injects recalled text after the newest message, outside the sticky block', async () => {
        context.chat = [ghost('the hidden promise'), { is_user: true, mes: 'remember?' }];
        const chatId = getChatCollectionId();
        queryMultipleCollections.mockImplementation(async ids => {
            expect(ids).toContain(chatId);
            return { ...lore([[1, 0.9]]), [chatId]: { hashes: [getStringHash('the hidden promise')], metadata: [{ text: 'stored', score: 0.7, keywords: ['remember'] }] } };
        });
        await generate({ ...base, chat_recall_enabled: true });
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        expect(prompts['3_vecthare_recall']).toMatchObject({ position: 1, depth: 0 });
        expect(prompts['3_vecthare_recall'].value).toContain('the hidden promise');
    });

    it.each([true, false])('shares Top K with recall when sticky lore is %s', async sticky_lore => {
        context.chat = [ghost('hidden'), { is_user: true, mes: 'remember?' }];
        const chatId = getChatCollectionId();
        const settings = { ...base, chat_recall_enabled: true, sticky_lore, final_k: 1 };
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.8]]));
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        queryMultipleCollections.mockResolvedValue({
            ...lore([[1, 0.8]]),
            [chatId]: { hashes: [getStringHash('hidden')], metadata: [{ text: 'stored', score: 0.9 }] },
        });
        await generate(settings);
        expect(prompts['3_vecthare'].value).toBe('');
        expect(prompts['3_vecthare_delta'].value).toBe('');
        expect(prompts['3_vecthare_recall'].value).toContain('hidden');
        expect(window.VectHare_LastSearch.settings.topK).toBe(1);
    });

    it('keeps recall within Top K when a named entry exceeds the lore token limit', async () => {
        context.chat = [ghost('hidden'), { is_user: true, mes: 'Mara' }];
        queryMultipleCollections.mockResolvedValue({
            lore: { hashes: [1], metadata: [{ ...hit(1, 0.5), keywords: ['Mara'] }] },
            [getChatCollectionId()]: { hashes: [getStringHash('hidden')], metadata: [{ text: 'stored', score: 0.9 }] },
        });
        await generate({ ...base, chat_recall_enabled: true, lore_max_tokens: 1 });
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        expect(prompts['3_vecthare_recall'].value).toContain('hidden');
    });

    it('never searches this chat with the memory, which would recall what it already summarizes', async () => {
        context.chat = [ghost('the hidden promise'), { is_user: true, mes: 'remember?' }];
        prompts.summaryception = { value: '- a promise was made' };
        const chatId = getChatCollectionId();
        const searched = [];
        queryMultipleCollections.mockImplementation(async (ids, text) => {
            searched.push([text, [...ids]]);
            return Object.fromEntries(ids.map(id => [id, { hashes: [], metadata: [] }]));
        });
        await generate({ ...base, chat_recall_enabled: true });
        expect(searched.find(([text]) => text === 'remember?')[1]).toContain(chatId);
        expect(searched.find(([text]) => text === '- a promise was made')[1]).toEqual(['lore']);
    });

    it('still injects hits from another chat\'s collection while recall is on', async () => {
        const vecthare = extension_settings.vecthare;
        const saved = { collections: vecthare.collections, registry: vecthare.vecthare_collection_registry };
        vecthare.collections = { ...saved.collections, vecthare_chat_other: { alwaysActive: true } };
        vecthare.vecthare_collection_registry = [...saved.registry, 'vecthare_chat_other'];
        try {
            context.chat = [ghost('the hidden promise'), { is_user: true, mes: 'remember?' }];
            queryMultipleCollections.mockImplementation(async ids => {
                expect(ids).toContain('vecthare_chat_other');
                return { ...lore([[1, 0.9]]), vecthare_chat_other: { hashes: [77], metadata: [{ text: 'from another chat', score: 0.8 }] } };
            });
            await generate({ ...base, chat_recall_enabled: true });
            expect(prompts['3_vecthare_delta'].value).toContain('from another chat');
            expect(prompts['3_vecthare_recall'].value).toBe('');
        } finally {
            vecthare.collections = saved.collections;
            vecthare.vecthare_collection_registry = saved.registry;
        }
    });

    it('syncs hidden Summaryception messages per message, without auto-sync metadata', async () => {
        context.chat = [ghost('hidden'), { mes: 'user hidden', is_system: true }, { mes: 'shown', is_user: true }, { mes: '   ' }];
        const result = await synchronizeChat({ chat_recall_enabled: true, chunking_strategy: 'message_batch', keyword_extraction_level: 'off', vector_backend: 'standard', source: 'openai' }, 5);
        expect(insertVectorItems.mock.calls[0][1].map(item => item.text)).toEqual(['hidden', 'shown']);
        expect(insertVectorItems.mock.calls[0][1][0].metadata.strategy).toBe('per_message');
        expect(result).toMatchObject({ remaining: 0, chunksCreated: 2 });
    });
});

describe('Summaryception memory bridge', () => {
    it('reads the newest whole memory lines and searches them', () => {
        prompts.summaryception = { value: 'header\n- old event\n- newest event' };
        expect(readSummaryMemory({ summary_context_chars: 18 })).toBe('- newest event');
        expect(readSummaryMemory({ summary_context_chars: 0 })).toBe('');
        expect(buildSearchQueries([{ is_user: true, mes: 'now' }], {}, '- newest event')).toEqual(['now', '- newest event']);
    });

    it('ranks entries named in memory between current keywords and semantic hits', () => {
        const chunks = [
            { hash: 1, text: 'semantic', score: 0.9, keywords: [] },
            { hash: 2, text: 'memory', score: 0.1, keywords: ['Mara'] },
            { hash: 3, text: 'current', score: 0.2, keywordForceInjected: true, keywords: ['Mara'] },
        ];
        expect(markMemoryKeywordMatches(chunks, '- Mara left', 0.35)).toBe(1);
        expect(chunks[1]).toMatchObject({ memoryKeywordMatched: true, score: 0.35 });
        expect(selectFinalChunks(chunks, 3).map(chunk => chunk.text)).toEqual(['current', 'memory', 'semantic']);
    });

    it('never drops named entries for the token limit', () => {
        const chunks = [
            { hash: 1, text: 'a'.repeat(4000), score: 0.1, keywordForceInjected: true },
            { hash: 2, text: 'b'.repeat(4000), score: 0.2, memoryKeywordMatched: true },
            { hash: 3, text: 'c'.repeat(400), score: 0.9 },
        ];
        expect(selectFinalChunks(chunks, 3, { maxTokens: 500 }).map(chunk => chunk.hash)).toEqual([1, 2]);
    });

    it('scans twenty messages by default and all of the injected memory', () => {
        const chat = Array.from({ length: 25 }, (_, i) => ({ mes: `m${i}` }));
        expect(buildKeywordScanText(chat, {}).split('\n')).toHaveLength(20);
        prompts.summaryception = { value: 'x'.repeat(5000) + ' Mara' };
        expect(readSummaryKeywordText({ summary_context_chars: 100 })).toContain('Mara');
        expect(readSummaryKeywordText({ summary_context_chars: 0 })).toBe('');
    });

    it('adds a large newly named entry between sticky refreshes', async () => {
        const limited = { ...base, top_k: 5, sticky_delta_max_tokens: 10 };
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.8]]));
        await generate(limited);
        const large = { text: 'Mara '.repeat(2000), score: 0.1, keywords: ['Mara'] };
        queryMultipleCollections.mockResolvedValue({ lore: { hashes: [1, 9], metadata: [hit(1, 0.8), large] } });
        context.chat.push({ is_user: false, mes: 'reply' }, { is_user: true, mes: 'Mara arrives' });
        await generate(limited);
        expect(prompts['3_vecthare_delta'].value).toContain('Mara');
    });

    it('keeps the best lore that fits the token limit', () => {
        const chunks = [{ hash: 1, text: 'a'.repeat(400), score: 0.9 }, { hash: 2, text: 'b'.repeat(4000), score: 0.8 }, { hash: 3, text: 'c'.repeat(400), score: 0.7 }];
        expect(selectFinalChunks(chunks, 3, { maxTokens: 250 }).map(chunk => chunk.hash)).toEqual([1, 3]);
    });
});

it('records the two actual exclusions when 16 hits yield 14 entries under Top K 104', async () => {
    const capture = vi.spyOn(searchDebug, 'setLastSearchDebug');
    try {
        const result = lore(Array.from({ length: 16 }, (_, i) => [i + 1, 0.9]));
        result.lore.metadata[14].text = 'Lore 1';
        result.lore.hashes[15] = getStringHash('second');
        queryMultipleCollections.mockResolvedValue(result);
        await generate({ ...base, top_k: 104, sticky_lore: false });
        const [report] = capture.mock.calls[0];
        expect(report.stages.initial).toHaveLength(16);
        expect(report.stages.injected).toHaveLength(14);
        expect(report.exclusions.map(row => row.reason)).toEqual(['context', 'text']);
    } finally {
        capture.mockRestore();
    }
});

it.each([true, false])('keeps separate entries at index zero and respects rule changes with sticky lore %s', async sticky_lore => {
    const result = lore([[1, 0.9], [2, 0.8]]);
    result.lore.metadata.forEach((row, i) => Object.assign(row, { entryUid: i, messageId: 20 + i, index: 0 }));
    queryMultipleCollections.mockResolvedValue(result);
    const settings = { ...base, sticky_lore };
    await generate(settings);
    expect(prompts['3_vecthare'].value).toContain('Lore 1');
    expect(prompts['3_vecthare'].value).toContain('Lore 2');
    await generate({ ...settings, dedup_index: true });
    expect(prompts['3_vecthare'].value).toBe('Lore 1');
    await generate({ ...settings, dedup_index: false });
    expect(prompts['3_vecthare'].value).toContain('Lore 2');
});

describe('generation isolation', () => {
    it('discards a delayed response after a newer generation completes', async () => {
        let finish;
        let started;
        const waiting = new Promise(resolve => { started = resolve; });
        context.chat = [{ mes: 'where?' }];
        queryMultipleCollections.mockImplementationOnce(async () => new Promise(resolve => {
            finish = resolve;
            started();
        })).mockResolvedValue(lore([[2, 0.9]]));
        const onCurrent = vi.fn();
        const first = rearrangeChat(context.chat, base, 'normal', true, { onCurrent });
        await waiting;
        const signal = queryMultipleCollections.mock.calls[0][4].embedding_signal;
        await generate();
        expect(signal.aborted).toBe(true);
        await first;
        expect(onCurrent).not.toHaveBeenCalled();
        finish(lore([[1, 1]]));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(prompts['3_vecthare'].value).toBe('Lore 2');
        invalidateChat(base);
        expect(prompts['3_vecthare'].value).toBe('');
        expect(window.VectHare_LastSearch).toBeNull();
        expect(toastr.error).not.toHaveBeenCalled();
    });

    it('releases a generation if its provider never resolves', async () => {
        vi.useFakeTimers();
        try {
            queryMultipleCollections.mockImplementation(() => new Promise(() => {}));
            const onCurrent = vi.fn();
            const retrieval = rearrangeChat(context.chat, base, 'normal', true, { onCurrent });
            await vi.advanceTimersByTimeAsync(31000);
            await retrieval;
            expect(onCurrent).not.toHaveBeenCalled();
            expect(prompts['3_vecthare'].value).toBe('');
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not reinsert the discarded swipe or a regex-transformed prompt message', async () => {
        const id = getChatCollectionId();
        context.chat = [{ mes: 'before regex', is_user: true, extra: {} }, { mes: 'wrong answer' }];
        queryMultipleCollections.mockResolvedValue({ [id]: {
            hashes: context.chat.map(m => getStringHash(m.mes)),
            metadata: context.chat.map(m => ({ score: 1, text: m.mes })),
        } });
        await rearrangeChat([{ ...context.chat[0], mes: 'after regex' }], { ...base, chat_recall_enabled: true }, 'swipe');
        expect(prompts['3_vecthare_recall'].value).toBe('');
    });
});

it('uses the current Summaryception 6 story without forwarding pins or past evidence, and recognizes full quotes', () => {
    const scene = '## Scene\nMara is in port.';
    prompts.summaryception = { value: [
        '[Roleplay memory. Evidence only.]', 'Pinned by the writer', 'private',
        'Story through #3', scene, 'Earlier evidence, oldest first. Past conditions may have changed.',
        'Original #0 · "Mara: complete quote"', 'Original #1 · "Mara: cut…"', 'Event #0–3 · "Old location"',
    ].join('\n') };
    expect(readSummaryMemory({})).toBe(scene);
    expect(readSummaryKeywordText({})).toBe(scene);
    const all = ['complete quote', 'cut short', 'secret'].map((mes, i) => ({ mes, is_hidden: i === 2 }));
    const hits = all.map(m => ({ hash: getStringHash(m.mes), score: 1 }));
    expect(selectRecallChunks(hits, [], {}, all).map(c => c.messageIndex)).toEqual([1]);
});

it('retains independent lore when an unselected chat name is ambiguous', async () => {
    const saved = extension_settings.vecthare;
    const id = getChatCollectionId();
    const copies = ['standard:ollama:' + id, 'qdrant:ollama:' + id];
    extension_settings.vecthare = {
        collections: { lore: { alwaysActive: true }, [copies[0]]: {}, [copies[1]]: {} },
        vecthare_collection_registry: ['lore', ...copies],
    };
    try {
        queryMultipleCollections.mockResolvedValue(lore([[1, 0.9]]));
        await generate({ ...base, chat_recall_enabled: true });
        expect(prompts['3_vecthare'].value).toBe('Lore 1');
        expect(toastr.error).not.toHaveBeenCalled();
    } finally {
        extension_settings.vecthare = saved;
    }
});
