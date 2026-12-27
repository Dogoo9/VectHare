# Similharity 3.3.0

Similharity provides the [VectHare extension](https://github.com/Dogoo9/VectHare) with full-metadata Vectra storage, Qdrant access, embedding adapters and scored retrieval across collections. It runs inside SillyTavern's Node.js server. Install only on a trusted server. The plugin can read and modify the current account's vector files and contact configured embedding and database endpoints.

## Installation

Enable `enableServerPlugins: true` in SillyTavern's `config.yaml`. From the SillyTavern directory on a fresh installation, run

```sh
git clone -b Similharity-Plugin https://github.com/Dogoo9/VectHare.git plugins/similharity
npm ci --prefix plugins/similharity
```

For an existing installation, retain the plugin directory and its Git branch. Check for local changes before updating. SillyTavern can update Git installations on startup if `enableServerPluginsAutoUpdate` is enabled. Restart the server after changing plugin files. Reload VectHare and check `/api/plugins/similharity/health` while logged in. Its version should be `3.3.0` and its capabilities should include `query-multi` and `hashes-only`.

## Retrieval

Use `/api/plugins/similharity` as the base path. Requests use SillyTavern authentication and headers. JSON bodies accept `backend` (`vectra`, `standard` as an alias, or `qdrant`), `source`, `model` and `collectionId`. Keep the same source and model for indexing and retrieval. Embeddings from different models can be incompatible even if they have the same dimensions.

| Route | Behavior |
| --- | --- |
| `POST /chunks/query` | Searches one collection. Supply `queryVector` or `searchText`, `topK`, `threshold` and optional `includeVectors`. |
| `POST /chunks/query-multi` | Searches 1–64 targets in input order with one shared query vector and at most four concurrent searches. |
| `POST /chunks/hybrid-query` | Combines Qdrant vector and keyword evidence. Optional `keywords` and `hybridOptions` support weighted and reciprocal-rank fusion. |
| `POST /chunks/list` | Returns `items`, `total`, `offset`, `limit` and `hasMore`. Set `hashesOnly` for lightweight synchronization. |
| `GET /chunks/:hash` | Retrieves a chunk using collection fields as query parameters. JSON-encode `filters`. |
| `POST /chunks/insert` | Upserts `items` containing `hash`, `text` and optional `index`, `metadata` and `vector`. |
| `PATCH /chunks/:hash/text` | Re-embeds `text`. Send `preserveHash: true` to keep the stored ID, metadata references and lexical mapping. Omitting this option recalculates the hash for older clients. Check for `stable-hash-edits` in the health response before using this option. |
| `PATCH /chunks/:hash/metadata` | Updates `metadata` while retaining core identity fields. |
| `POST /chunks/delete` | Deletes the supplied `hashes` within the collection. |
| `POST /chunks/stats` | Returns collection statistics. |
| `POST /chunks/purge` | Removes the targeted collection or shared Qdrant tenant. |
| `POST /purge-all` | Deletes the requesting user's entire local vectors folder. Back up before use. |

### Scored search across collections

Send the following body to `POST /chunks/query-multi`. Group targets by backend, provider and model. Use separate calls for different embedding spaces.

```json
{
  "backend": "vectra",
  "source": "transformers",
  "searchText": "Where did Mara hide the key?",
  "targets": [{ "collectionId": "story" }, { "collectionId": "lore" }],
  "topK": 5,
  "threshold": 0.25
}
```

The response contains a `results` array with one object per target. Each object has a `results` array of hits with `hash`, `text`, `score` and `metadata`, or an `error` string if that search failed. Empty collections return an empty array. A supplied `queryVector` skips inference. Each target receives its own limit. The client can then apply its global prompt budget. Requests with malformed targets or missing shared tenant filters fail before embedding.

For `/chunks/list`, pass a nonnegative `offset` and positive `limit`. Increment the offset by the actual item count. When Qdrant returns `nextCursor`, include it as `cursor` alongside the offset in the next request. Treat the cursor as opaque, including numeric zero. Keep the same filters. A hash-only page contains `{"hash":123}` objects and omits all text, metadata and vectors.

### Storage and isolation

Vectra uses SillyTavern's existing source, collection and model directories. A bounded cache checks the file revision before reuse. The limits are 32 files and 64 MiB of serialized index data. Decoded memory usage varies. Similharity serializes its writes per index and stages a complete file before replacing the original. It checks for concurrent external changes before replacement. Other processes do not participate in the plugin's write queue. Use one writer per index.

Initialize Qdrant through `POST /backend/init/qdrant` with `host` and `port`, or `url` and `apiKey`. The active client belongs to the requesting SillyTavern account. Accounts using the same Qdrant database must still use distinct collection names or logical IDs. With shared storage, use `collectionId` set to `vecthare_multitenancy` and the logical collection ID in `filters.sourceId` on every operation. For multi-query, include the filter on each target. Shared points use `content_type` for compatibility. Check connectivity with `GET /backend/health/qdrant`.

The last successful Qdrant connection remains active if a reconnect fails. Physical collection names must fit one URL path segment. New collections receive payload indexes. Connecting no longer recreates indexes on every existing collection. Legacy installations can preview point-ID migration at `POST /backend/migrate/qdrant` with `{"collectionId":"vecthare_main","dryRun":true}`. Make a backup before opting into writes with `dryRun: false`.

Native hybrid retrieval runs keyword and vector searches concurrently. It ranks up to 1,000 keyword candidates by distinct term coverage before fusion. Reciprocal-rank confidence weights each signal by its similarity and relative rank on a 0–1 scale. Raw rank scores remain available in `debug.rawRrfScore`. Check retrieval thresholds after updating.

### Embeddings and discovery

- `POST /get-embedding` and `POST /batch-embeddings` accept `text` or `texts` respectively. Host batch adapters receive up to 16 inputs. Older hosts can fall back to single-text methods. Responses must match the number of inputs and contain consistent, finite vectors.
- Supported sources include transformers, OpenAI, Together AI, Mistral, ElectronHub, OpenRouter, Nomic AI, Cohere, Ollama, llama.cpp, vLLM, Google, Extras, BananaBread and KoboldCpp. Client-computed vectors can also be supplied.
- `embeddingPrefix` applies to model input only. Stored text and lexical matching use the original passage. For models with asymmetric instructions, use the document prefix for inserts and text updates and the query prefix for searches.
- `POST /rerank` sends a query and documents to the configured BananaBread reranking endpoint. Both BananaBread endpoints preserve reverse proxy paths.
- `GET /collections` discovers stored indexes. `GET /sources` lists sources. `POST /open-folder` opens a local collection folder on the server machine.

## Verification

Run `npm test` in this directory. The optional Qdrant lifecycle test requires a dedicated `QDRANT_TEST_URL` and optionally `QDRANT_TEST_API_KEY`. It creates and removes its own test collection. The other tests use temporary directories or mocked requests.

Run `node bench/recall.js` for an offline benchmark. It measures 20 warm Vectra searches over 2,000 synthetic 128-dimensional vectors, the byte count of a hash-sync response and mock Qdrant request counts. It uses temporary files and no embedding provider.

Original plugin by Coneja-Chibi. MIT license.
