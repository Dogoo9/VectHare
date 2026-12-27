// @vitest-environment jsdom
/**
 * Smoke test for the UI modules: renders the settings panel and opens each
 * modal against stubbed SillyTavern APIs, failing on any thrown error or
 * console.error. This catches broken imports, undefined references and
 * missing template elements, which the unit tests do not cover.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import $ from 'jquery';
import { defaultSettings } from '../core/default-settings.js';
import { resolveRetrievalBudgets } from '../core/retrieval-budget.js';

const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ success: true, items: [], collections: [], results: [], hashes: [], healthy: true }),
    text: async () => '',
}));

// One collection (with an HTML-ish name) so the browser renders a card.
const XSS_NAME = '<img src=x onerror="window.__xss=1">';
vi.mock('../core/collection-loader.js', async importOriginal => ({
    ...await importOriginal(),
    discoverExistingCollections: vi.fn(async () => []),
    doesChatHaveVectors: vi.fn(),
    loadAllCollections: vi.fn(async () => [{
        id: 'vecthare_chat_alice_u1',
        registryKey: 'standard:transformers:vecthare_chat_alice_u1',
        name: XSS_NAME,
        backend: 'standard',
        source: 'transformers',
        model: '',
        models: [],
        chunkCount: 3,
        scope: 'chat',
        type: 'chat',
        collectionType: 'chat',
        enabled: true,
    }]),
}));

let errors;

beforeAll(() => {
    $.fx.off = true;
});

beforeEach(async () => {
    errors = [];
    vi.stubGlobal('$', $);
    vi.stubGlobal('jQuery', $);
    vi.stubGlobal('toastr', { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() });
    vi.stubGlobal('confirm', vi.fn(() => false));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.map(String).join(' ')));
    window.addEventListener('error', event => errors.push(String(event.error)));

    const { extension_settings } = await import('../../../../extensions.js');
    extension_settings.vecthare = { collections: {}, vecthare_collection_registry: [] };
    document.body.innerHTML = '<div id="extensions_settings2"></div>';
});

afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function baseSettings() {
    return structuredClone(defaultSettings);
}

describe('UI smoke test', () => {
    it('renders the settings panel and its sections', async () => {
        const { renderSettings } = await import('../ui/ui-manager.js');
        const callbacks = { onVectorizeAll: vi.fn(), onPurge: vi.fn(), onRunDiagnostics: vi.fn() };
        renderSettings('extensions_settings2', baseSettings(), callbacks);
        await flush();

        expect(document.querySelector('#vecthare_settings')).not.toBeNull();
        expect(document.querySelector('#vecthare_log_level').value).toBe('info');
        $('#vecthare_purge').trigger('click');
        expect(callbacks.onPurge).toHaveBeenCalled();
        // Exercise a few change handlers.
        $('#vecthare_source').val('openai').trigger('change');
        $('#vecthare_log_level').val('debug').trigger('change');
        await flush();
        expect(errors).toEqual([]);
    });

    it('keeps the depth slider, saved value and label in sync above 20', async () => {
        const { renderSettings } = await import('../ui/ui-manager.js');
        const { extension_settings } = await import('../../../../extensions.js');
        const settings = { ...baseSettings(), query: 72 };
        renderSettings('extensions_settings2', settings, {});
        const slider = $('#vecthare_query_depth');
        expect(slider.attr('max')).toBe('100');
        expect(slider.val()).toBe('72');
        expect($('#vecthare_query_depth_value').text()).toBe('72');
        slider.val(100).trigger('input');
        expect(extension_settings.vecthare.query).toBe(100);
        const { checkInsertQueryCounts } = await import('../diagnostics/configuration.js');
        expect(checkInsertQueryCounts(extension_settings.vecthare).status).toBe('pass');
        expect(checkInsertQueryCounts({ ...settings, query: 101 }).status).toBe('fail');
        expect($('#vecthare_query_depth_value').text()).toBe('100');
        expect(document.querySelectorAll('#vecthare_topk')).toHaveLength(1);
        expect(document.querySelectorAll('#vecthare_topk_value')).toHaveLength(1);
    });

    it('shows the active final limit and lets the Max Entries slider replace a saved override', async () => {
        const { renderSettings } = await import('../ui/ui-manager.js');
        const { extension_settings } = await import('../../../../extensions.js');
        const { checkInsertQueryCounts } = await import('../diagnostics/configuration.js');
        const settings = { ...baseSettings(), top_k: 3, final_k: 25 };
        renderSettings('extensions_settings2', settings, {});

        expect($('#vecthare_topk').val()).toBe('25');
        expect($('#vecthare_topk_value').text()).toBe('25');
        expect(checkInsertQueryCounts(settings).status).toBe('warning');
        expect($('#vecthare_candidate_k_value').text()).toBe('100');
        $('#vecthare_topk').val(2).trigger('input');

        expect($('#vecthare_topk_value').text()).toBe('2');
        expect($('#vecthare_candidate_k').val()).toBe('22');
        expect($('#vecthare_candidate_k_value').text()).toBe('22');
        expect(extension_settings.vecthare.candidate_k).toBeNull();
        expect(resolveRetrievalBudgets(settings).finalK).toBe(2);
        expect(resolveRetrievalBudgets(extension_settings.vecthare).finalK).toBe(2);
    });

    it('shows the effective candidate range without overwriting a smaller saved preference', async () => {
        const { renderSettings } = await import('../ui/ui-manager.js');
        const settings = { ...baseSettings(), top_k: 500, candidate_k: 50, candidate_k_max: 200 };
        renderSettings('extensions_settings2', settings, {});

        const candidates = $('#vecthare_candidate_k');
        expect(candidates.val()).toBe('500');
        expect($('#vecthare_candidate_k_value').text()).toBe('500');
        $('#vecthare_topk').val(5).trigger('input');
        expect(candidates.val()).toBe('50');
        expect(candidates.attr('min')).toBe('5');
        expect(candidates.attr('max')).toBe('200');
        candidates.val(100).trigger('input');
        expect(settings.candidate_k).toBe(100);
        expect($('#vecthare_candidate_k_value').text()).toBe('100');
    });

    it('opens the diagnostics modal', async () => {
        const { renderSettings } = await import('../ui/ui-manager.js');
        const { openDiagnosticsModal } = await import('../ui/diagnostics-modal.js');
        renderSettings('extensions_settings2', baseSettings(), { onVectorizeAll: vi.fn(), onPurge: vi.fn(), onRunDiagnostics: vi.fn() });
        openDiagnosticsModal();
        await flush();
        expect($('#vecthare_diagnostics_modal').length).toBe(1);
        expect(errors).toEqual([]);
    });

    it('opens the database browser', async () => {
        const { initializeDatabaseBrowser, openDatabaseBrowser } = await import('../ui/database-browser.js');
        initializeDatabaseBrowser(baseSettings());
        await openDatabaseBrowser();
        await flush();
        expect(document.querySelector('#vecthare_database_browser_modal')).not.toBeNull();
        const card = document.querySelector('.vecthare-collection-card');
        expect(card).not.toBeNull();
        expect(card.querySelector('img')).toBeNull(); // name is escaped, not rendered as HTML
        expect(card.textContent).toContain(XSS_NAME);

        $('.vecthare-tab-btn[data-tab="search"]').trigger('click');
        $('.vecthare-tab-btn[data-tab="bulk"]').trigger('click');
        $('.vecthare-tab-btn[data-tab="collections"]').trigger('click');
        await flush();

        $('.vecthare-action-activation').first().trigger('click');
        await flush();
        expect($('#vecthare_activation_editor_modal').length).toBe(1);

        $('.vecthare-action-rename').first().trigger('click');
        await flush();
        expect($('#vecthare_rename_modal').length).toBe(1);
        expect($('#vecthare_rename_modal input').val()).toBe(XSS_NAME);
        expect(window.__xss).toBeUndefined();
        expect(errors).toEqual([]);
    });

    it('opens the chunk visualizer', async () => {
        const { initializeVisualizer, openVisualizer } = await import('../ui/chunk-visualizer.js');
        initializeVisualizer();
        openVisualizer({ chunks: [{ hash: 1, index: 0, text: 'A <b>memory</b>', metadata: { keywords: ['x"y'] } }], collectionType: 'chat' }, 'vecthare_chat_test', baseSettings());
        await flush();
        expect(document.querySelector('.vecthare-chunk-item')).not.toBeNull();
        expect(document.body.innerHTML).not.toContain('<b>memory</b>');
        expect(errors).toEqual([]);
    });

    it('opens the content vectorizer', async () => {
        const { openContentVectorizer } = await import('../ui/content-vectorizer.js');
        await openContentVectorizer();
        await flush();
        expect(document.querySelector('#vecthare_content_vectorizer_modal, .vecthare-content-vectorizer-modal, #vecthare_cv_modal')).not.toBeNull();
        expect(errors).toEqual([]);
    });

    it('opens the search debug modal with no prior search', async () => {
        const { openSearchDebugModal } = await import('../ui/search-debug.js');
        openSearchDebugModal();
        await flush();
        expect(errors).toEqual([]);
    });

    it('preserves an older insert-only limit when loading the extension', async () => {
        const { extension_settings } = await import('../../../../extensions.js');
        extension_settings.vecthare.insert = 7;
        await import('../index.js');
        await vi.waitFor(() => expect($('#vecthare_topk').val()).toBe('7'));
        expect(resolveRetrievalBudgets(extension_settings.vecthare).finalK).toBe(7);
        expect(errors).toEqual([]);
    });

    it('opens the text cleaning manager', async () => {
        const { openTextCleaningManager } = await import('../ui/text-cleaning-manager.js');
        openTextCleaningManager();
        await flush();
        expect(errors).toEqual([]);
    });
});

it('shows and saves independent deduplication rules with index matching off by default', async () => {
    const { renderSettings } = await import('../ui/ui-manager.js');
    const { extension_settings } = await import('../../../../extensions.js');
    const settings = baseSettings();
    renderSettings('extensions_settings2', settings, {});
    expect($('#vecthare_dedup_rules input:checked')).toHaveLength(5);
    expect($('#vecthare_dedup_index').prop('checked')).toBe(false);
    $('#vecthare_dedup_index').prop('checked', true).trigger('change');
    $('#vecthare_dedup_entry_uid').prop('checked', false).trigger('change');
    expect(extension_settings.vecthare).toMatchObject({ dedup_index: true, dedup_entry_uid: false, dedup_hash: true });
});

it('navigates the drawer by keyboard and reflects retrieval changes on Chat', async () => {
    const { renderSettings } = await import('../ui/ui-manager.js');
    renderSettings('extensions_settings2', baseSettings(), {});
    const chat = document.querySelector('#vecthare_tab_chat_btn');
    chat.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement.id).toBe('vecthare_tab_retrieval_btn');
    expect(document.querySelector('#vecthare_panel_chat').hidden).toBe(true);
    expect(document.querySelector('#vecthare_panel_retrieval').hidden).toBe(false);
    $('#vecthare_query_depth').val('36').trigger('input');
    chat.click();
    expect(chat.getAttribute('aria-selected')).toBe('true');
    expect($('#vecthare_overview_depth').text()).toBe('36');
});

it('keeps history stable while open and restores the latest search when reopened', async () => {
    const { createDebugData, setLastSearchDebug, clearSearchDebug, openSearchDebugModal } = await import('../ui/search-debug.js');
    for (const query of ['First query', 'Second query']) setLastSearchDebug({ ...createDebugData(), query });
    openSearchDebugModal();
    setLastSearchDebug({ ...createDebugData(), query: 'Latest query' });
    $('.vecthare-debug-history-tab[data-history-index="1"]').trigger('click');
    expect($('.vecthare-debug-query-preview').text()).toContain('First query');
    document.getElementById('vecthare_search_debug_close').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('#vecthare_search_debug_modal')).toHaveLength(0);
    openSearchDebugModal();
    expect($('.vecthare-debug-query-preview').text()).toContain('Latest query');
    clearSearchDebug();
    expect($('#vecthare_search_debug_modal')).toHaveLength(0);
});

it('connects the chosen backend for this chat and keeps the selection across settings changes', async () => {
    const { renderSettings } = await import('../ui/ui-manager.js');
    const { getChatCollectionId } = await import('../core/chat-vectorization.js');
    const { doesChatHaveVectors, registerCollection, chatSyncTarget, unregisterCollection } = await import('../core/collection-loader.js');
    const { getCollectionMeta } = await import('../core/collection-metadata.js');
    const { applySettingsSnapshot } = await import('../ui/settings-store.js');
    const id = getChatCollectionId();
    const matches = ['standard', 'qdrant'].map(backend => ({
        collectionId: id, registryKey: `${backend}:ollama:${id}`, backend, source: 'ollama', model: 'port', chunkCount: null,
    }));
    for (const item of matches) registerCollection(item.registryKey);
    doesChatHaveVectors.mockResolvedValueOnce({ hasVectors: true, allMatches: matches });
    const changed = vi.fn();
    renderSettings('extensions_settings2', baseSettings(), { onSyncTargetChanged: changed });
    $('#vecthare_autosync_enabled').prop('checked', true).trigger('input');
    await vi.waitFor(() => expect(document.querySelectorAll('input[name=vecthare_sync_target]')).toHaveLength(2));
    const dialog = document.getElementById('vecthare_autosync_confirm_modal');
    expect(dialog.textContent).toContain('Count unavailable');
    expect(dialog.querySelector('.vecthare-delete-ghost')).toBeNull();
    dialog.querySelectorAll('input')[1].click();
    dialog.querySelector('[data-action=reconnect]').click();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    applySettingsSnapshot({ chatSyncTargets: {} });
    expect(chatSyncTarget(id)).toBe(matches[1].registryKey);
    expect(getCollectionMeta(chatSyncTarget(id))).toMatchObject({ autoSync: true, storageLocator: { backend: 'qdrant', model: 'port' } });
    expect(getCollectionMeta(matches[0].registryKey).autoSync).toBe(false);
    unregisterCollection(matches[1].registryKey);
    expect(chatSyncTarget(id)).toBe(id);
    expect(errors).toEqual([]);
});
