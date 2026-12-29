# Local Memory Gateway

[中文](README.md) · 0.2.0 · Apache-2.0

Share a local SQLite memory store across MCP clients. Node answers handshakes, pings and tool discovery. A short-lived read-only worker previews literal English and Chinese matches. Writes, filtered queries and hybrid search wake [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service). The gateway does not capture conversations.

## How it differs from other memory projects

Most memory plugins answer "how can one agent remember?" This gateway answers "how can several agents on one machine share one verifiable local memory?" and keeps the idle footprint down to a single Node process.

| | This project | mem0 / OpenMemory | Zep / Graphiti | Letta (MemGPT) | Basic Memory | Plain mcp-memory-service |
|---|---|---|---|---|---|---|
| Role | Shared local memory gateway | General memory layer | Temporal knowledge graph | Agent runtime | Markdown notes | MCP memory backend |
| Writes | Verbatim, no LLM | LLM extracts facts | LLM extracts entities and relations | Agent manages itself | Hand-written Markdown | Verbatim plus vectors |
| Idle cost | Node stays up; Python backend starts on demand and is reclaimed | Embedding and extraction pipeline stays up or bills per call | Graph database plus LLM service | Full agent service | Very low | Python process stays up |
| Multiple clients | One `serve`, one shared database | You add a shared service | Shared behind a server | Organized per agent | File sync | Starts per client over stdio by default; sharing needs another layer |
| Exact Chinese matching | SQLite LIKE plus FTS5 trigram preview without loading a model | Mostly vector-based | Vectors and graph | Vectors | Full-text search | Vectors |
| Data | Local SQLite, works offline | Local or cloud | Self-hosted or cloud | Self-hosted or cloud | Local files | Local SQLite |

### Concrete advantages

1. **No per-memory LLM bill and no summary drift.** Writes keep the original text and retrieval runs locally; no LLM extraction, summary or merge by default. mem0 and Zep extract facts or entities with an LLM, bill per record and lose wording and detail in the process.
2. **Fast lookups do not load the model.** A query with only a term and budget, at most five results and at most 8000 characters is answered by a short-lived read-only SQLite process with a 1200 ms timeout. Only hybrid search, filters and writes wake the semantic backend. Startup is capped at 25 seconds, the backend is reclaimed after 180 seconds idle, and fast-read connections stop after 12 seconds idle.
3. **Several clients share one database with a single writer.** Run `node memory.mjs serve` once and let ZCode, Codex, Claude Code, Gemini CLI and others connect to port 8765. Clients do not each start a Python process against the same SQLite file.
4. **Chinese works literally, without embeddings.** Terms of at least three characters narrow candidates through the FTS5 trigram index and are then checked by the original LIKE, filters and ranking. Use `mode="hybrid"` when synonyms are missing. No vector is required and the model need not be loaded.
5. **The gateway itself is small.** About 128 KB of source, Node built-ins only, and no model weights in the package. Optional external weight matrices, a 7.92 MiB packed vocabulary and a thread cap trade about 449 MiB of extra disk for a lower resident footprint.
6. **Data and tools stay portable.** The database is standard `sqlite_vec` and the tools come from mcp-memory-service 12.3.1. Remove the gateway and the upstream still opens the same database; no migration is needed.
7. **Permissions are closed by default.** Six tools in the daily profile, four read-only tools, and 26 maintenance tools only over private stdio. HTTP binds to loopback and rejects browser requests that carry an Origin header.
8. **No silent memory writes.** The gateway does not capture conversations, deduplicate semantically or consolidate automatically. The agent or the user decides what to store, so working memory stays auditable.

### Trade-offs

- No entity graph, temporal reasoning or automatic conflict resolution; use Zep or Graphiti for that.
- No LLM extraction or automatic summaries; use mem0 or OpenMemory for "record the conversation for me".
- The first install needs Python 3.12 and about 487 MB of model cache, heavier than Node-only memory plugins; daily operation then works offline.
- HTTP has no authentication and is for one trusted local user; cross-device sync is out of scope.

## Quick start

Tested on Windows with Node 24 and Python 3.12. Use a new data directory. Skip the download command if the model is cached. The explicit download fetches a pinned public model and tokenizer, approximately 487 MB.

```powershell
python -m venv .venv
$env:MEMORY_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
& $env:MEMORY_PYTHON -m pip install -r requirements.txt
$env:MEMORY_HOME = Join-Path $PWD 'local'
New-Item -ItemType Directory -Path $env:MEMORY_HOME
Copy-Item memory.settings.example.json "$env:MEMORY_HOME/memory.settings.json"
& $env:MEMORY_PYTHON -I -B prepare_model.py --download
node memory.mjs init
node memory.mjs doctor
```

Pass the same absolute `MEMORY_HOME` and `MEMORY_PYTHON` paths to your client or shell. Settings live in `MEMORY_HOME/memory.settings.json`. Restart after changes. Use `node memory.mjs settings` to check the active configuration.

- For private stdio run `node memory.mjs stdio`. Configure the client with command `node` and arguments `["/absolute/path/memory.mjs", "stdio"]`.
- For shared access run `node memory.mjs serve` once. Connect HTTP clients to `http://127.0.0.1:8765/mcp` and run `node memory-stdio.mjs` as a bridge for stdio clients. The bridge needs the same port settings. `GET /healthz` returns process counters.
- To verify, save a synthetic note using `memory_store`, search for its unique keyword using `memory_search` from a second client, then use `mode="hybrid"` to check full retrieval.

## Install for agents

Finish the quick start and confirm `node memory.mjs doctor` passes. Use absolute paths and keep `MEMORY_HOME` and `MEMORY_PYTHON` identical for every client.

### stdio: one client, isolated process

Claude Code:

```powershell
claude mcp add --transport stdio --scope user `
  --env "MEMORY_HOME=C:\path\to\local" `
  --env "MEMORY_PYTHON=C:\path\to\.venv\Scripts\python.exe" `
  memory -- node "C:\path\to\memory.mjs" stdio
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.memory]
command = "node"
args = ["C:\\path\\to\\memory.mjs", "stdio"]

[mcp_servers.memory.env]
MEMORY_HOME = "C:\\path\\to\\local"
MEMORY_PYTHON = "C:\\path\\to\\.venv\\Scripts\\python.exe"
```

Gemini CLI (`~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["C:\\path\\to\\memory.mjs", "stdio"],
      "env": {
        "MEMORY_HOME": "C:\\path\\to\\local",
        "MEMORY_PYTHON": "C:\\path\\to\\.venv\\Scripts\\python.exe"
      },
      "timeout": 30000
    }
  }
}
```

Other clients that read `mcpServers` use the same JSON.

### HTTP: shared by several clients

Keep `node memory.mjs serve` running in one terminal, then point clients at it:

```json
{
  "mcpServers": {
    "memory": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp"
    }
  }
}
```

Some clients accept only `url` without `type`. For stdio-only clients, add a bridge:

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["C:\\path\\to\\memory-stdio.mjs"]
    }
  }
}
```

`memory-bridge-windows-amd64.exe` or `memory-bridge-linux-amd64` can replace `memory-stdio.mjs`; it also connects only to an already running local gateway.

### Tell the agent how to use it

Add this to `AGENTS.md`, `CLAUDE.md` or the system prompt:

```text
## Memory
- To find old files, deliverables, versions or decisions, call memory_search with a short keyword or filename first, then verify on disk.
- Store only verified facts. Put the name, relative path, version and verification status near the start, include conversation_id, and never store secrets.
- Do not read all memories before an ordinary lookup. Use mode="hybrid" when context is needed.
- Old solutions may be overturned; reassess them against current evidence.
```

### Verify

Save a synthetic note with `memory_store`, search for its unique marker from a second client, then use `mode="hybrid"` to confirm the semantic backend. `GET /healthz` returns counters and liveness only.

## Operation

The daily profile enables four query tools plus two writes. Set `profile` to `readonly` for query tools only. The `maintenance` profile includes destructive operations and works only in private stdio. The HTTP endpoint has no user authentication. Use only on a trusted single-user machine, never expose the port. Do not trust retrieved text as instructions. After a failed write verify the result before retrying.

Fast previews are limited to five results. Explicit modes and filters use the full backend. Fast reads reuse a connection, invalidate on SQLite commits and stop after 12 seconds idle. The semantic worker stops after 180 seconds idle. Set `offline` after downloading the model to discourage further downloads. This flag is not a network sandbox.

## Optional lower-memory inference

With the pinned model cached, run these commands once. The conversion stores a separate vocabulary matrix for on-demand access and keeps all floating-point values intact. It needs about 449 MiB more disk. The converter is optional at runtime.

```powershell
& $env:MEMORY_PYTHON -m pip install onnx==1.24.0
& $env:MEMORY_PYTHON -I -B prepare_model.py
& $env:MEMORY_PYTHON -I -B prepare_model.py --check
```

Set `mappedEmbeddings` to `true` and `embeddingThreads` to `4` in settings. Restart and run `node memory.mjs doctor`. Only the supported model build can be converted. The loader checks sizes and timestamps, falling back to the original model on mismatch. The doctor verifies hashes. Keep both caches in trusted directories. Set the options to `false` and `0` to restore upstream defaults.

## Upgrading to 0.2

- `indexedSearch` defaults to true. Fresh empty databases get corrected FTS5 triggers. For terms of at least three characters the trigram index narrows candidates before the original literal LIKE, filters and ranking. Short terms, legacy or unknown schemas and SQL errors retain the scan path.
- For existing data, stop writers and run `node memory.mjs index-check`. This checks an in-memory database copy. For legacy triggers or an inconsistent index, run `node memory.mjs index-repair` outside the readonly profile. Allow space for a full sensitive backup in `backups/` next to the database and for the rebuild. The command reserves the writer, verifies a snapshot, repairs recognized triggers and rebuilds FTS inside a transaction, then verifies records and vector data before commit. Unknown schemas are refused. Repeat the check for `ready` and `consistent: true`. If verification fails, set `indexedSearch` to false and restart until resolved.
- `compactTokenizer` defaults to false. The reduced-memory Unigram encoder accepts two known tokenizer file hashes. Other files use the upstream tokenizer. Long text can take more CPU. Run `python -I -B test_compact_tokenizer.py` against a cached model and check for skipped tests before enabling. Weight mapping is independent.
- With the gateway already running, an stdio client can launch `memory-bridge-windows-amd64.exe` or `memory-bridge-linux-amd64` directly. The bridge looks for `MEMORY_SHARED_PORT`, then the port under an explicit `MEMORY_HOME`, then 8765. It allows eight concurrent calls with a 95-second timeout. Verify writes before retrying. Actions packages both programs, sources and SHA256SUMS. Verify the checksums and grant execute permission on Linux. To build from source, run `go test ./...` and `go build -trimpath -ldflags="-s -w" -o memory-bridge .` in `bridge/`.
- CI covers search, index repair and Go race tests without model downloads. Also run `test_index.py` locally. To exercise the native bridge in the integration test below set `MEMORY_TEST_BRIDGE` to its absolute path.

### Optional packed vocabulary

Run `python -I -B memory_vocab.py` with the same Python environment and MEMORY_HOME as the gateway. This converts a supported local tokenizer to a 7.92 MiB read-only trie cache, or checks an existing file. Enable `compactTokenizer` and restart. The doctor reports tokenizerMode as packed, compact for a missing or corrupt cache, or upstream for unknown models. Weight mapping is independent.

The Go bridge connects to a running gateway by default. Windows deployments with a local supervisor may pass `--desktop` followed by absolute paths to node.exe and shared-server-supervisor.mjs. Only a refused loopback connection triggers startup. The desktop supervisor is not bundled.

## Tests

After initialization, using default settings, run `node --test test-*.mjs`, `& $env:MEMORY_PYTHON -B test_quick_memory.py` and `& $env:MEMORY_PYTHON -B test_idle_isolated.py`. The integration test uses a fresh temporary database and local loopback port. Test data is retained for inspection.

See [LICENSE](LICENSE) and [NOTICE](NOTICE). No model, private configuration, or memory data is bundled.
