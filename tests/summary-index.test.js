import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { extension_settings } from '../core/../../../../extensions.js';
import { chat_metadata } from '../core/../../../../../script.js';
import { openSummaryIndex } from '../core/summary-index.js';
import { isCollectionEnabled } from '../core/collection-metadata.js';
import { findChatCollections } from '../core/chat-cleanup.js';

const settings = { source: 'transformers', vector_backend: 'standard', score_threshold: 0.35, rate_limit_calls: 0 };
const snippets = [{ id: 'a', text: 'Mara sold the plans.' }, { id: 'b', text: 'Ivo spent a week at sea.' }];
let rows, inserted, requests;

beforeEach(() => {
    extension_settings.vecthare = {};
    chat_metadata.integrity = 'first';
    rows = [];
    inserted = [];
    requests = [];
    // Exercise the actual VectHare core, routing and native Standard backend.
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
        if (!url.startsWith('/api/vector/')) return new Response('', { status: 404 });
        const body = JSON.parse(opts.body);
        requests.push({url, body});
        if (url.endsWith('/list')) return Response.json(rows.map(r => r.hash));
        if (url.endsWith('/insert')) {
            rows.push(...body.items);
            inserted.push(...body.items);
        }
        if (url.endsWith('/delete')) rows = rows.filter(r => !body.hashes.includes(r.hash));
        if (url.endsWith('/query')) {
            // Native ST sends only passing metadata, without scores.
            return Response.json({ hashes: rows.map(r => r.hash), metadata: rows.slice(0, 1) });
        }
        return Response.json({});
    }));
});
afterEach(() => vi.unstubAllGlobals());

it('routes summary vectors separately and reconciles without re-embedding unchanged text', async () => {
    const index = openSummaryIndex(settings, 'card-A');
    expect(index.enabled).toBe(false);
    index.enable();
    await index.sync(snippets);
    await index.sync(snippets);
    expect(inserted).toHaveLength(2);
    const key = 'standard:transformers:' + index.id;
    expect(findChatCollections('test-chat', null)).toContain(key);
    expect(isCollectionEnabled(key)).toBe(false);
    extension_settings.vecthare.collections[key].enabled = true;
    expect(isCollectionEnabled(index.id)).toBe(false);
    expect(await index.search(snippets, 'Who betrayed us?')).toEqual(['a']);
    expect(requests.at(-1).body).toMatchObject({ collectionId: index.id, threshold: 0.35 });
    const replacement = [{ id: 'a', text: 'Mara kept the secret.' }];
    expect(await index.search(replacement, 'Who betrayed us?')).toEqual([]);
    await index.sync(replacement);
    expect(rows.map(row => row.text)).toEqual([replacement[0].text]);
    rows[0].text = 'superseded text';
    expect(await index.search(replacement, 'Who betrayed us?')).toEqual([]);
    await index.remove();
    expect(rows).toEqual([]);
    expect(findChatCollections('test-chat', null)).not.toContain(key);
});

it('separates banks, branches and embedding profiles', () => {
    const first = openSummaryIndex(settings, 'card-A');
    expect(openSummaryIndex(settings, 'card-B').id).not.toBe(first.id);
    expect(openSummaryIndex({ ...settings, source: 'ollama' }, 'card-A').id).not.toBe(first.id);
    chat_metadata.integrity = 'other';
    expect(openSummaryIndex(settings, 'card-A').id).not.toBe(first.id);
});

it('stops between batches and queues removal behind an interrupted build', async () => {
    const controller = new AbortController();
    const index = openSummaryIndex({ ...settings, insert_batch_size: 1 }, 'card-A');
    expect(index.enabled).toBe(false);
    index.enable();
    const syncing = index.sync(snippets, controller.signal, done => { if (done === 1) controller.abort(); });
    const removal = index.remove();
    await expect(syncing).rejects.toMatchObject({ name: 'AbortError' });
    await removal;
    expect(inserted).toHaveLength(1);
    expect(rows).toHaveLength(0);
});

it('uses the same model for deletion and insertion after editing a summary', async () => {
    const index = openSummaryIndex({ ...settings, source: 'ollama', ollama_model: 'test-model', use_alt_endpoint: true, alt_endpoint_url: 'http://localhost:11434' }, 'card-A');
    index.enable();
    await index.sync(snippets.slice(0, 1));
    await index.sync([]);
    const calls = requests.filter(r => r.url.endsWith('/delete') || r.url.endsWith('/insert'));
    expect(calls.map(r => r.body.model)).toEqual(['test-model', 'test-model']);
});

it('keeps the last successful rows if indexing a replacement fails', async () => {
    const index = openSummaryIndex(settings, 'replacement');
    index.enable();
    await index.sync(snippets);
    const failed = new AbortController();
    await expect(index.sync([{ id: 'a', text: 'new' }], failed.signal, () => failed.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(rows.map(row => row.text)).toEqual(snippets.map(item => item.text));
    expect(requests.filter(req => req.url.endsWith('/delete'))).toHaveLength(0);
});
