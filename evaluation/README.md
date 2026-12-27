# Retrieval evaluation

## Fusion

Run `npm run evaluate:retrieval [-- dataset.json]` to compare dense, lexical, standard reciprocal rank fusion (RRF), weighted and heuristic weighted ranking, and an optional precomputed reranker. The checked-in dataset contains six synthetic queries with graded relevance. Replace it with representative judgments before making deployment decisions.

The harness reports Recall@3, mean reciprocal rank, nDCG@3, precision among up to three returned hits, sample variance and a normal-approximation 95% confidence interval. It counts duplicate document identifiers once. Aggregate statistics give each dataset equal weight. Timing averages 200 fusion iterations per query and excludes model or backend work.

The browser and harness use the same client-side ranking functions. Each document gets one rank per list even when a backend returns a mix of number and string IDs. Standard RRF orders by the sum of `1 / (k + rank)` and breaks ties in input order. For prompt thresholds, the hybrid client scales this sum against two first-place votes. The raw score stays in the explanation. Weighted fusion clips cosine similarities to the unit interval and uses `BM25 / (BM25 + 3)` for lexical scores. This stays stable with a single candidate or a flat batch.

In [the recorded run](results.json), weighted and heuristic weighted tied on MRR and nDCG@3. All local methods tied on Recall@3 and precision. The default remains `heuristic_weighted`. The optional reranker requires a separately supplied ranking. Heuristic deployments can override a parameter from `HEURISTIC_WEIGHTED_DEFAULTS` with a `hybrid_heuristic_<snake_case_name>` setting.

## Lexical search

Run `node scripts/benchmark-lexical.js` from VectHare's root. To rerun the previous implementation on the exact same fixture, supply a directory containing that source tree. For example, with the original commit available locally, run the following in Bash.

```sh
prior=$(mktemp -d)
git archive 80dc977 core/lexical-index.js core/bm25-scorer.js utils/logger.js package.json | tar -xf - -C "$prior"
node scripts/benchmark-lexical.js "$prior"
node scripts/benchmark-lexical.js
```

This checks 14 targeted [roleplay queries](roleplay-cases.json) against 5,000 synthetic documents. Eight English cases cover items, people, locations and misleading word order. Six cover multilingual names or unspaced text. The remaining documents share repeated warehouse vocabulary. Each query has one designated source. The query set intentionally probes known failure modes and cannot establish a general recall rate.

| Measurement | 80dc977 | Updated |
| --- | ---: | ---: |
| Correct first hit | 5 of 14 | 14 of 14 |
| Correct hit in top three | 9 of 14 | 14 of 14 |
| Warm rare-query median | 16.47 ms | 0.010 ms |
| Warm warehouse-query median | 15.44 ms | 0.91 ms |
| One-document replacement median | 22.52 ms | 1.72 ms |
| Serialized index, UTF-8 bytes | 1,032,611 | 422,738 |

These are local Node 26.15.1 measurements with an in-memory Web Storage substitute, 21 warm queries per timing group and nine replacements. They include JSON work. Real browser storage, mobile hardware, network calls, embeddings and generation have separate costs. The first read after reload rebuilds term postings from stored documents.

Only single-user mode adopts legacy browser indexes without an account owner. On shared servers, each account gets an independent cache. A lexical-only collection may need a fresh local index after upgrade or on a new device. Hybrid search can score dense results in a fresh browser.
