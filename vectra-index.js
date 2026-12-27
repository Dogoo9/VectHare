import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sanitize from 'sanitize-filename';
import vectra from 'vectra';

// Use serialized index size as an eviction budget. Vectra stores decoded JS
// arrays in memory, so the actual memory footprint depends on vector density.
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 32;
const cache = new Map();
const queues = new Map();
const dimensions = new WeakMap();
let bytes = 0;

function evict(file) {
    const entry = cache.get(file);
    if (entry) {
        bytes -= entry.size;
        cache.delete(file);
    }
}

/** Resolve the host's user/source/collection/model layout without collapsing empty components. */
export function indexPath(directories, collectionId, source, model) {
    const parts = [source, collectionId];
    if (model) parts.push(model);
    const safe = parts.map(component => typeof component === 'string' && sanitize(component));
    if (safe.some(component => !component)) throw new Error('Invalid collection, source or model.');
    return path.resolve(directories.vectors, ...safe, 'index.json');
}

// User-configured vector roots may be links. Do not follow a link inside
// a source, collection or model folder to another index.
async function checkFolders(root, file) {
    let parent = root;
    for (const part of path.relative(root, path.dirname(file)).split(path.sep)) {
        parent = path.join(parent, part);
        try {
            if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Invalid vector folder.');
        } catch (error) {
            if (error.code === 'ENOENT') return;
            throw error;
        }
    }
}

async function revision(file) {
    try {
        const stat = await fs.lstat(file, { bigint: true });
        if (!stat.isFile()) throw new Error('Invalid vector index.');
        return { size: Number(stat.size), stamp: [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

/** Read a snapshot. A native ST write or delete invalidates the cached revision. */
export async function getIndex(directories, collectionId, source, model, queryVector) {
    const file = indexPath(directories, collectionId, source, model);
    await checkFolders(path.resolve(directories.vectors), file);
    return readIndex(file, queryVector);
}

/** Count a discovered index at its actual path, including legacy nested model paths. */
export async function countIndexItems(file) {
    const store = await readIndex(path.resolve(file));
    return store ? (await store.listItems()).length : 0;
}

async function readIndex(file, queryVector, retry = true) {
    const current = await revision(file);
    const cached = cache.get(file);
    evict(file);
    if (!current) return null;
    const entry = current.stamp === cached?.stamp ? cached : {
        ...current,
        ready: (async () => {
            const store = new vectra.LocalIndex(path.dirname(file));
            const items = await store.listItems(); // Coalesce concurrent first reads.
            dimensions.set(store, items[0]?.vector?.length);
            return store;
        })(),
    };
    if (entry.size <= MAX_BYTES) {
        cache.set(file, entry);
        bytes += entry.size;
        while (bytes > MAX_BYTES || cache.size > MAX_FILES) evict(cache.keys().next().value);
    }
    let store;
    try {
        store = await entry.ready;
    } catch (error) {
        if (cache.get(file) === entry) evict(file);
        // A purge or external writer can replace the file between stat and
        // Vectra's first read. Retry that race, but surface corrupt indexes.
        if (retry && (await revision(file))?.stamp !== current.stamp) return readIndex(file, queryVector, false);
        throw error;
    }
    const dimension = dimensions.get(store);
    if (queryVector && dimension && queryVector.length !== dimension) {
        throw new Error('Query dimensions do not match the index.');
    }
    return store;
}

// A whole-user purge waits for all of this user's writers. Independent
// collections can still progress concurrently, including after a failed write.
function enqueue(root, file, work) {
    const dependencies = file === root
        ? [...queues].filter(([key]) => key === root || key.startsWith(root + path.sep)).map(([, task]) => task)
        : [queues.get(root), queues.get(file)];
    const pending = Promise.allSettled(dependencies).then(work);
    queues.set(file, pending);
    return pending.finally(() => {
        if (queues.get(file) === pending) queues.delete(file);
    });
}

/** Publish one complete Vectra index by rename, retaining the previous file on failure. */
export function modifyIndex(directories, collectionId, source, model, operation, create = false) {
    const root = path.resolve(directories.vectors);
    const file = indexPath(directories, collectionId, source, model);
    return enqueue(root, file, async () => {
        await checkFolders(root, file);
        const old = await revision(file);
        if (!operation) {
            // The default index can have sibling model subfolders.
            await fs.rm(file, { force: true });
            evict(file);
            return;
        }
        if (!old && !create) return operation(null);
        const folder = path.dirname(file);
        const temporary = path.join(folder, '.similharity-' + randomUUID() + '.tmp');
        try {
            if (old) {
                await fs.copyFile(file, temporary, fs.constants.COPYFILE_FICLONE);
            } else {
                await fs.mkdir(folder, { recursive: true });
                await fs.writeFile(temporary, JSON.stringify({ version: 1, metadata_config: {}, items: [] }), { flag: 'wx' });
            }
            const staged = new vectra.LocalIndex(folder, path.basename(temporary));
            // ST's older Vectra ignores the filename and writes index.json
            // directly if the plugin's own dependencies have not been installed.
            if (staged.indexName !== path.basename(temporary)) throw new Error('Install Similharity dependencies before writing.');
            const result = await operation(staged);
            if (result === 0) return result; // Delete found no matching hashes.
            if ((await revision(file))?.stamp !== old?.stamp) throw new Error('Index changed during update. Retry the operation.');
            await fs.rename(temporary, file);
            evict(file);
            return result;
        } finally {
            await fs.rm(temporary, { force: true });
        }
    });
}

/** Delete the current user's indexes after outstanding writes finish. */
export function purgeIndexes(directories) {
    const root = path.resolve(directories.vectors);
    return enqueue(root, root, async () => {
        for (const file of cache.keys()) if (file.startsWith(root + path.sep)) evict(file);
        await fs.rm(root, { recursive: true, force: true });
        await fs.mkdir(root, { recursive: true });
    });
}
