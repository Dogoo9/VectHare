# 🐰 VectHare - Advanced RAG for SillyTavern

> Find earlier dialogue, character details and lore for the current scene. VectHare searches indexed material and adds selected passages to SillyTavern's prompt.

![Version](https://img.shields.io/badge/version-2.3.0--alpha-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Status](https://img.shields.io/badge/status-Active-brightgreen)

---

This fork pairs VectHare 2.3.0-alpha with Similharity 3.3.0 on the `Similharity-Plugin` branch. Restart SillyTavern after updating the plugin and reload each browser tab. Existing choices for providers, indexing, hybrid search and prompt budgets are preserved.

## Starting a long roleplay

1. In **Setup**, select the embedding provider and storage backend. Use the same embedding model for indexing and search. Changing models can require a new collection.
2. In **Chat**, use **Add content** for lorebooks or documents. **Sync chat** indexes the open conversation. **Auto-sync this chat** keeps its index current. When several providers have a copy, select the intended collection. Uploaded transcripts get their own IDs.
3. In **Retrieval → Search and ranking**, try **Enable Hybrid Search** for names, phrases and paraphrases. The lexical index lives in this browser. A new browser can still rank dense hits. On shared servers, rebuild older lexical-only indexes whose owner cannot be established.
4. In **Retrieval → Prompt budget**, start with a small lore allowance and inspect **Chat → Search Debug** after a few turns. Max entries limits the number of hits. Exact matches can exceed the lore token estimate. Limit recalled dialogue separately in characters. Lower either allowance if the model starts repeating earlier scenes.
5. On smaller screens, use **Collections → View Chunks**, select a passage, then use **Back to chunks** to return to the list. **Save** applies pending text and metadata edits. Text editing requires the matching plugin and a server-side embedding provider.

### Storage and performance

Similharity can embed a search once for up to 64 compatible collections. Searches with different embedding profiles stay separate. VectHare reads one paginated hash snapshot for a full sync and reconciles partial failures before retrying. Local Transformers and Ollama writes use up to 16 inputs per batch. Your configured rate limit still applies. **Setup → Rate and batch limits** controls the maximum number of calls and the interval.

When replacing a chat index, VectHare verifies the requested hashes before removing obsolete rows. A failed run can leave completed rows alongside the previous ones. Repeating the operation reuses those rows. Back up your data before replacing or purging a collection. Native SillyTavern search can omit numerical similarity scores. In that case the client uses the server's accepted threshold as a lower bound and preserves rank on ties.

Chat retrieval and semantic World Info each have a 30-second deadline. Timed-out work cannot update a later prompt. Retrieval depends on what was indexed, the search terms and the available prompt space. See [the synthetic evaluation and its limits](evaluation/README.md).

### Optional Summaryception integration

With the matching [Summaryception fork](https://github.com/Dogoo9/Extension-Summaryception), configure an embedding provider and backend here, then choose **Summaryception → Settings → Optional semantic search → Enable and sync** for the active bank. This sends active summaries and subsequent search queries to the configured provider. It is off by default.

VectHare maintains a separate index for each chat, bank and provider configuration. The `summaryception_idx_v1_` collections stay disabled for ordinary lore injection. Summaryception receives ranked IDs, verifies them against current memory, and selects summaries within its own prompt budget. Original-message recall is independent. Repeated syncs only embed missing or changed summaries. Remove the index from Summaryception before changing providers or uninstalling to clean up the stored copy.

Summaryception 6 keeps the current story and selects earlier evidence. When VectHare uses that memory for lore search, it reads the current story first and excludes the writer's pinned section and past quotations from this extra search. Set **Summaryception Memory Used for Search** to 0 to disable it. This is separate from the optional event index above.

**Recall earlier messages** indexes chat messages and can send their text to the configured embedding provider. Leave it off initially if Summaryception already recalls enough exact dialogue. When enabled, VectHare checks hits against live history and skips visible dialogue, discarded swipes, manually hidden messages and complete originals already quoted by Summaryception.

### The Problem It Solves

- 😩 Your character forgets important story details from 50 messages ago
- 💸 Long conversations choke your token budget with irrelevant history
- ✍️ You manually edit context to remind characters of key events
- 🤖 Character memories aren't flexible or intelligent

**VectHare's Solution:** Automatically extract relevant memories from your entire chat history using semantic search, with smart temporal decay that lets older memories fade naturally, and conditional rules to control exactly when memories activate.

---

## ✨ Key Features

### 🧠 Intelligent Context Retrieval
- **Semantic search** through your entire chat history
- Find relevant messages even from hundreds of messages ago
- Replace manual memory management with automatic retrieval
- Works with any embedding model (local or cloud-based)

### ⏰ Temporal Decay System
- **Memories naturally fade** over time, just like humans
- Exponential or linear decay modes
- Set custom half-life for how quickly memories decay
- Protect important scenes from fading (temporally blind)
- Optional feature—disable if you want permanent memory

### 🎭 Conditional Activation Rules
- Activate memory chunks based on **character emotions** (happy, sad, angry, etc.)
- Trigger on **conversation topics** or keywords
- Smart recency checks (activate only for recent events)
- Character Expressions integration for sprite-based emotion detection
- Fallback to keyword-based emotions if no expressions extension

### 🎬 Scene Management
- **Mark scenes** in your chat to group related messages
- Scene chunks are treated as single units for retrieval
- Perfect for story arcs, major events, or important character moments

### 📦 Multiple Vector Backends
- **Standard (Vectra)**: ST's built-in file-based storage (great for getting started)
- **Qdrant**: Enterprise-grade with HNSW indexing, cloud support, advanced filtering

### 📄 Multi-Content Vectorization
- Chat conversations (with automatic chunking strategies)
- Lorebook entries (preserve structure with per-entry chunks)
- Character definitions and personality
- Custom content types

### 🔍 Advanced Chunking Strategies
- **Per Message**: Each message = one chunk (best for chat recall)
- **Conversation Turns**: Group by speaker turns
- **Message Batch**: Process in configurable batches
- **Per Scene**: Scene-marked groups become chunks

### 🗃️ Database Browser
- Browse all vector collections (chat, lorebook, character)
- View chunk counts and metadata
- Enable/disable collections on the fly
- Export and import collections for backup/sharing
- Use **Duplicate collection** on a collection card to choose a name and destination: Standard (Vectra) or Qdrant. The destination defaults to the source backend. Copies preserve stored vectors and metadata without re-embedding; Similharity and a configured destination connection are required. Names accept 1–160 letters, numbers, underscores or hyphens. Qdrant multitenancy must be off when Qdrant is involved. Verified copies start paused so you can enable them when ready; incomplete copies remain paused for review or deletion.
- In the chunk visualizer, **Bulk select mode** shows a checkbox for each chunk. Enable or disable only the selected chunks, with changes saved immediately. **Select filtered** includes matches beyond the loaded page; selections survive sorting and filtering, and the count identifies any hidden selections.

Duplicates have independent chunk settings: enable/disable switches, keywords,
conditions, scene state and temporal immunity are saved per collection. Hashes
stay unchanged to preserve group and summary references. Existing duplicates can
also be edited independently after updating and reloading SillyTavern. Values
already overwritten by the former shared-state behavior cannot be recovered
automatically; adjust those entries separately in each collection.

Wiki imports use the [SillyTavern Fandom Scraper server plugin](https://github.com/SillyTavern/SillyTavern-Fandom-Scraper). Install it in SillyTavern's `plugins` directory, enable `enableServerPlugins` in `config.yaml`, and restart SillyTavern. A Fandom or MediaWiki article URL selects that article; comma-separated page names select several pages. A wiki root URL with an empty filter requests all pages. Authentication and plugin errors appear in the importer; a 403 requires refreshing your SillyTavern session.

### 🔎 Chunk Visualizer
- View all chunks in a collection
- Edit chunk text and metadata
- Mark chunks as temporally blind (immune to decay)
- Search and filter chunks

### 🚨 Comprehensive Diagnostics
Built-in diagnostic tool that checks everything and offers auto-fixes for common issues.

---

## 🚀 How It Works

### The RAG Pipeline

```
┌─────────────────────────────────────────────────────────────┐
│  1. VECTORIZATION                                           │
│  ─────────────────                                          │
│  Chat messages are chunked and embedded into vectors        │
│  Each chunk stores: text, metadata, keywords, source        │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│  2. SEARCH & RETRIEVAL                                      │
│  ──────────────────────                                     │
│  When generating a response, recent messages are queried    │
│  against the vector database to find semantically similar   │
│  chunks from your chat history                              │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│  3. FILTERING & SCORING                                     │
│  ─────────────────────                                      │
│  • Apply temporal decay (older = lower score)               │
│  • Evaluate conditional activation rules                    │
│  • Boost by keywords                                        │
│  • Re-rank by relevance                                     │
└─────────────────────────────────────────────────────────────┘
                              ↓
┌─────────────────────────────────────────────────────────────┐
│  4. CONTEXT INJECTION                                       │
│  ───────────────────                                        │
│  Top-scoring chunks are formatted and injected into the     │
│  prompt before generation                                   │
└─────────────────────────────────────────────────────────────┘
```

---

## 🗄️ Backend Comparison

| Backend | Best For | Pros | Cons |
|---------|----------|------|------|
| **Standard (Vectra)** | Getting started, small datasets | No dependencies, works out of box | Slower with large datasets |
| **Qdrant** | Production, cloud deployments | Enterprise-grade, advanced filtering | Requires running Qdrant server |

> 💡 **Need help choosing?** Start with Standard. Upgrade to Qdrant when you have 10k+ vectors.

---

## ⏳ Temporal Decay System

Memories don't stick around forever. VectHare implements intelligent temporal decay that makes memories naturally fade over time.

### How It Works

**Exponential Decay** (default):
```
relevance = original_score × (0.5 ^ (message_age / half_life))
```

For example, with half-life = 50:
| Messages Ago | Relevance |
|--------------|-----------|
| 0 | 100% |
| 50 | 50% |
| 100 | 25% |
| 150 | 12.5% |

### Configuration Options
- **Enabled**: Toggle decay on/off (default: OFF)
- **Mode**: Exponential or Linear
- **Half-life**: Messages until 50% relevance (default: 50)
- **Floor**: Minimum relevance, prevents complete forgetting (default: 0.3)
- **Temporally Blind**: Mark important chunks to be immune to decay

> 💡 **Pro Tip:** Set a high floor (0.5+) to keep important memories accessible even when old. Mark character introductions as temporally blind!

---

## 🎭 Conditional Activation Rules

Control precisely **when** chunks activate using intelligent rules.

### Rule Types

| Type | Description | Example |
|------|-------------|---------|
| 🎬 **Emotion** | Activate when character feels specific emotion | Activate sad memories when character is sad |
| 🔑 **Keyword** | Activate when keywords appear in chat | Activate "treasure" memories when discussing treasure |
| 📍 **Recency** | Activate only for recent messages | Only use memories from last 10 messages |
| 🎯 **Combined** | Mix multiple conditions with AND/OR | Emotion=happy AND keyword contains "party" |

Supports 28 emotion types with Character Expressions integration!

---

## 💾 Installation

### Step 1: Install the Extension

1. Open SillyTavern in your browser
2. Go to **Extensions** panel (puzzle piece icon)
3. Click **"Install Extension"**
4. Paste this URL:
   ```
    https://github.com/Dogoo9/VectHare
   ```
5. Click **Install**

That's it! VectHare will be downloaded and enabled automatically.

### Step 2: Configure Embedding Provider
1. Open **Extensions → VectHare → Setup**
2. Select your embedding provider (Transformers, OpenAI, Ollama, BananaBread, etc.)
3. Configure API keys if using cloud providers

### Step 3: (Optional) Install Similharity Plugin

Update the plugin and extension together when using shared Qdrant storage. The plugin reports each logical collection separately and scopes reads, edits, and purges to that collection.

Similharity enables Qdrant and adds scored search, full chunk metadata and editing to Standard (Vectra). Native Standard search can run without it.

```bash
cd SillyTavern/plugins
git clone -b Similharity-Plugin https://github.com/Dogoo9/VectHare.git similharity
cd similharity
npm install
```

Add to `config.yaml`:
```yaml
enableServerPlugins: true
```

Restart SillyTavern.

---

## 🔄 Auto-Updates

VectHare has `auto_update: true` in its manifest. If you installed via `git clone`, SillyTavern will automatically check for and apply updates!

Look for the update notification in the Extensions panel, or manually check with the "Check for Updates" button.

---

## ⚙️ Settings Overview

### 🎛️ Core Settings
| Setting | Description |
|---------|-------------|
| **Vector Backend** | Standard or Qdrant |
| **Embedding Provider** | 15+ providers supported |
| **API URL** | Custom endpoint for local providers |

### 💬 Chat Vectorization
| Setting | Description |
|---------|-------------|
| **Enable Auto-Sync** | Automatically vectorize new messages |
| **Chunking Strategy** | Per Message, Conversation Turns, Message Batch, Per Scene |
| **Score Threshold** | Minimum similarity to include chunk (0.0-1.0) |
| **Query Depth** | How many recent messages activation triggers and conditions can scan (1–100, default 2). Each trigger or pattern can set a shorter scan depth. |
| **Max Entries to Inject (Top K)** | Total entries across stable lore, per-turn additions and recalled messages. A named entry takes priority and still uses a slot. |
| **Qdrant Candidates** | Candidates per collection for each search, before filtering. The minimum is Top K. A backend can fetch more internally for scoring. |
| **Semantic World Info** | When enabled, the World Info scan handles vectorized lorebooks separately. **Top-K per Lorebook** and **Max Entries** cap each book and the combined total, even with **Enabled for all entries** checked. |

For example, with Top K set to 3, two cached entries and one recalled message fill the prompt allowance. Filters, duplicate removal and token limits can leave slots empty. The Database Browser has its own results limit per collection.

Query Depth limits activation checks. Semantic search uses the latest user message and the end of the latest reply separately. World Info has its own query depth.

### Deduplication rules

Expand **Deduplication rules** below **Dedup Depth**. Chat retrieval compares hashes, lorebook entry UIDs, chunk IDs and message IDs within a collection. Message IDs apply to messages without chunk IDs. Equal text also matches across collections after whitespace normalization. Each rule has its own switch.

**Same index (legacy)** defaults to off because separate entries can share a position. Changes apply on the next generation without reindexing. Use **Search Debug → Deduplication Inspector** to compare skipped entries with their matches. These settings leave the visible chat check and semantic World Info scan unchanged.

### ⏰ Temporal Decay
| Setting | Description |
|---------|-------------|
| **Enabled** | Toggle decay system |
| **Mode** | Exponential or Linear |
| **Half-life** | Messages until 50% relevance |
| **Floor** | Minimum relevance multiplier |

---

## 🎯 Pro Tips & Best Practices

### 🧠 Memory Quality
- **Per Message chunks work best** for dialogue-heavy chats
- **Mark scenes for major events** to keep them cohesive
- **Set temporally blind on character intros** so your AI never forgets who people are

### 🚀 Performance
- **Start with Standard backend** - upgrade to Qdrant when needed
- **Large chats (10k+ messages)?** Qdrant handles it smoothly
- **Lower score threshold** if memories aren't being retrieved (try 0.3)

### 🎭 Conditional Activation
- **Pair emotions with Character Expressions** for sprite-based detection
- **Add topic keywords** to make memories context-aware
- **Use recency rules** for time-sensitive information

### 💾 Data Management
- **Export collections regularly** as backups
- **Run diagnostics** if something feels off
- **Check the Database Browser** to see what's actually stored

---

## 🐛 Troubleshooting

### "No embeddings available"
1. Enable Vectors extension in main ST settings
2. Select embedding provider in VectHare settings
3. Add API key if using cloud provider
4. Run Diagnostics to verify connectivity

### Chunks not being retrieved
1. Click "Vectorize" button to index current chat
2. Lower score threshold (try 0.3)
3. Check Chunk Visualizer to verify chunks exist
4. Run Diagnostics for detailed health check

### "Backend health check failed"
1. Run Diagnostics to see which backend failed
2. **Qdrant**: Ensure Similharity plugin is installed
3. **Qdrant**: Ensure Qdrant server is running
4. **Fallback**: Switch to Standard backend

### Slow performance
1. Switch to the Qdrant backend for large datasets
2. Increase chunk size (fewer, larger chunks)
3. Reduce query depth and insert count

### Memory forgetting important details
1. Mark important chunks as **temporally blind**
2. Increase the decay floor value
3. Lower score threshold
4. Add conditional activation rules for topic-specific recall

---

## 📖 Documentation

Detailed docs available in the `/docs` folder:
- `ARCHITECTURE.md` - System design
- `PLUGGABLE_BACKENDS.md` - Backend implementation
- `METADATA_ARCHITECTURE.md` - Chunk metadata system
- `TEMPORAL_DECAY.md` - Decay formulas and tuning

---

## 🔗 Requirements

### Required
- **SillyTavern** (latest version)
- **Embedding Provider** (one of 15+ supported)

### Optional
- **Similharity Plugin** - For the Qdrant backend
- **Character Expressions** - For sprite-based emotion detection

---

## Offline verification

Run `npm test` from the VectHare directory. To exercise the real server routes on Node 22.13 or later, set `SIMILHARITY_PATH` to the absolute path of the matching Similharity checkout before running the tests. The integration test uses a temporary Vectra directory, a simulated embedding endpoint and no live SillyTavern instance. Run `node scripts/benchmark-lexical.js` for the synthetic search benchmark.

## 🤝 Contributing

Found a bug? Have an idea? Contributions welcome!

- 🐛 **Issues**: Report bugs on GitHub
- 💡 **Features**: Open a discussion first
- 🔧 **PRs**: Follow the code standards in `CLAUDE.md`

---

## 📜 License

MIT License - See LICENSE file for details.

---

## 🙏 Credits

**VectHare** created with 💜 by **Coneja Chibi**

Special thanks to the SillyTavern community for feedback and testing!

---

## 🌟 Support

If VectHare helps your roleplay:
- ⭐ Star the repo on GitHub
- 💬 Share your experience
- 🐛 Report bugs to help improve it
- 📚 Contribute docs or examples

---

*"It's like having a memory that actually works."* 🐰✨
