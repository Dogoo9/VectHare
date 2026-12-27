// Run from the VectHare root. Optionally supply another source tree as argv[2].
// No network or SillyTavern data. A Map simulates a synchronous Web Storage API.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
} });
const lexical = await import(pathToFileURL(resolve(process.argv[2] || '.', 'core/lexical-index.js')));
const cases = JSON.parse(readFileSync(new URL('../evaluation/roleplay-cases.json', import.meta.url), 'utf8'));
const documents = cases.flatMap(({ source, distractor }, i) => [
    { hash: i * 2, text: distractor },
    { hash: i * 2 + 1, text: source },
]);
for (let n = documents.length; n < 5000; n++) {
    documents.push({ hash: n, text: `At the docks, the guard recorded parcel ${n} in warehouse ${n % 120}.` });
}
const id = 'synthetic';
const search = q => lexical.searchLexicalIndex(id, q, 8);
const start = performance.now();
lexical.indexLexicalItems(id, documents);
const buildMs = performance.now() - start;
const bytes = [...storage.values()].reduce((total, raw) => total + Buffer.byteLength(raw), 0);
const ranks = cases.map(({ query }, i) => search(query).findIndex(row => row.hash === i * 2 + 1) + 1);
const median = (task, iterations = 21) => {
    const samples = [];
    for (let i = 0; i < iterations; i++) {
        const start = performance.now();
        task(i);
        samples.push(performance.now() - start);
    }
    return samples.sort((a, b) => a - b)[Math.floor(iterations / 2)];
};
const rareMs = median(i => search(cases[i % cases.length].query));
const commonMs = median(i => search('warehouse ' + (i % 120)));
const replaceMs = median(i => lexical.indexLexicalItems(id, [{ hash: 2500, text: 'Changing parcel ' + i }]), 9);
console.log(JSON.stringify({
    node: process.version, documents: documents.length, cases: cases.length,
    top1: ranks.filter(rank => rank === 1).length,
    top3: ranks.filter(rank => rank > 0 && rank <= 3).length,
    top1Misses: cases.filter((_, i) => ranks[i] !== 1).map(row => row.query),
    bytes, buildMs, medianMs: { rareMs, commonMs, replaceMs },
}, null, 2));
