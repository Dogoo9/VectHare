import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import vectra from 'vectra';
import { getIndex, indexPath, modifyIndex, purgeIndexes } from '../vectra-index.js';

test('declared Vectra package can create and open a local index', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'similharity-vectra-'));
    try {
        const index = new vectra.LocalIndex(directory);
        await index.createIndex();
        assert.equal(await index.isIndexCreated(), true);
        assert.deepEqual(await index.listItems(), []);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

async function fixture(t) {
    const vectors = await mkdtemp(path.join(tmpdir(), 'similharity-vectra-'));
    t.after(() => rm(vectors, { recursive: true, force: true }));
    return [{ vectors }, 'vh:chat:note', 'ollama', 'family/model'];
}

test('host Vectra can read plugin writes, and concurrent cold reads share the host snapshot', async t => {
    const host = createRequire(new URL('../../../package.json', import.meta.url));
    try {
        host.resolve('vectra');
    } catch {
        return t.skip('SillyTavern dependencies not present');
    }
    const { LocalIndex } = host('vectra');
    const args = await fixture(t);
    const dir = path.join(args[0].vectors, 'ollama', 'vhchatnote', 'familymodel');
    const native = new LocalIndex(dir);
    await native.createIndex();
    const first = { vector: [1, 0], metadata: { hash: 1, text: 'native', index: 0 } };
    await native.insertItem(first);
    const reads = await Promise.all(Array.from({ length: 8 }, () => getIndex(...args)));
    assert.ok(reads.every(store => store === reads[0]));
    assert.equal((await reads[0].queryItems(first.vector, '', 1))[0].item.metadata.text, 'native');
    await modifyIndex(...args, store => store.insertItem({ vector: [0, 1], metadata: { hash: 2, text: 'plugin' } }));
    const reopened = new LocalIndex(dir);
    assert.deepEqual((await reopened.listItems()).map(item => item.metadata.text), ['native', 'plugin']);

    await assert.rejects(modifyIndex(...args, async store => {
        await store.deleteItem((await store.listItems())[0].id);
        await reopened.insertItem({ vector: [0, 1], metadata: { hash: 3, text: 'external' } });
    }), /changed during update/);
    assert.deepEqual((await (await getIndex(...args)).listItems()).map(item => item.metadata.hash), [1, 2, 3]);
});

test('a purge between the revision check and cold load yields an empty index', async t => {
    const args = await fixture(t);
    const file = indexPath(...args);
    await new vectra.LocalIndex(path.dirname(file)).createIndex();
    const original = vectra.LocalIndex.prototype.loadIndexData;
    t.mock.method(vectra.LocalIndex.prototype, 'loadIndexData', async function () {
        await rm(file);
        await original.call(this);
    }, { times: 1 });
    assert.equal(await getIndex(...args), null);
});

test('a whole-account purge runs after queued writes and before later writes', async t => {
    const args = await fixture(t);
    const save = hash => modifyIndex(...args, store => store.insertItem({ vector: [1], metadata: { hash } }), true);
    await Promise.all([save(1), save(2), purgeIndexes(args[0]), save(3)]);
    const items = await (await getIndex(...args)).listItems();
    assert.deepEqual(items.map(item => item.metadata.hash), [3]);
});
