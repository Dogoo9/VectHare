// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import $ from 'jquery';
import { queryMultipleCollections } from '../core/core-vector-api.js';
import { bindSearchEvents, resetSearchEventsBound } from '../ui/database-browser-search.js';
import { browserState } from '../ui/database-browser-state.js';

vi.mock('../core/core-vector-api.js', () => ({ queryMultipleCollections: vi.fn() }));
vi.mock('../ui/database-browser.js', () => ({ findCollectionByKey: vi.fn() }));
vi.mock('../ui/chunk-visualizer.js', () => ({ openVisualizer: vi.fn() }));

beforeEach(() => {
    vi.stubGlobal('$', $);
    document.body.innerHTML = `
        <input id="vecthare_semantic_search" value="needle">
        <input type="number" id="vecthare_search_topk" value="5" min="1" max="50">
        <input type="number" id="vecthare_search_threshold" value="0.3" min="0" max="1" step="0.05">
        <button id="vecthare_search_btn"></button>
        <div id="vecthare_search_results"></div>`;
    browserState.collections = [{ id: 'a' }, { id: 'b' }];
    browserState.settings = { hybrid_search_enabled: true };
    browserState.keywordFilter = '';
    bindSearchEvents();
});

afterEach(() => {
    resetSearchEventsBound();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it.each([
    [-1, 0, 1, 0],
    [999, 1.5, 50, 1],
    [2.8, -1, 2, 0],
    ['', '', 5, 0.3],
])('normalizes browser Top K %s and minimum score %s', async (count, score, topK, threshold) => {
    queryMultipleCollections.mockResolvedValue({});
    $('#vecthare_search_topk').val(count);
    $('#vecthare_search_threshold').val(score);
    await $('#vecthare_search_btn').triggerHandler('click');
    expect(queryMultipleCollections).toHaveBeenCalledWith(['a', 'b'], 'needle', topK, threshold, browserState.settings);
    expect($('#vecthare_search_topk').val()).toBe(String(topK));
    expect($('#vecthare_search_threshold').val()).toBe(String(threshold));
});

it('applies the minimum hybrid score and Top K per collection while keeping metadata aligned', async () => {
    queryMultipleCollections.mockResolvedValue({
        a: { hashes: [1, 2, 3], metadata: [{ score: 0.6, text: 'best' }, { score: 0.5 }, { score: 0.4 }] },
        b: { hashes: [4, 5], metadata: [{ score: 0.3, text: 'boundary' }, { score: 0.2, text: 'below' }] },
    });
    $('#vecthare_search_topk').val(1);
    await $('#vecthare_search_btn').triggerHandler('click');
    expect(browserState.searchResults.a.hashes).toEqual([1]);
    expect(browserState.searchResults.b.hashes).toEqual([4]);
    expect($('.vecthare-search-result-text').map((_, el) => el.textContent).get()).toEqual(['best', 'boundary']);
    $('#vecthare_search_topk').val(3);
    await $('#vecthare_search_btn').triggerHandler('click');
    expect(browserState.searchResults.b.hashes).toEqual([4]);
    expect(browserState.searchResults.b.metadata).toHaveLength(1);
    expect($('#vecthare_search_results').text()).not.toContain('below');
});

it('keeps zero-score matches at minimum score zero, then filters by keyword', async () => {
    queryMultipleCollections.mockResolvedValue({
        a: { hashes: [1, 2], metadata: [{ score: 0.3 }, { score: 0, keywords: ['archer'] }] },
    });
    browserState.keywordFilter = 'archer';
    $('#vecthare_search_threshold').val(0);
    await $('#vecthare_search_btn').triggerHandler('click');
    expect(browserState.searchResults.a.hashes).toEqual([1, 2]);
    expect($('.vecthare-search-result')).toHaveLength(1);
    expect($('.vecthare-search-result').attr('data-hash')).toBe('2');
});
