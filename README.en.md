# Local Memory Gateway

[中文](README.md) · 0.1.0 · Apache-2.0

Share a local SQLite memory store across MCP clients. Node answers handshakes, pings and tool discovery. A short-lived read-only worker previews literal English and Chinese matches. Writes, filtered queries and hybrid search wake [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service). The gateway does not capture conversations.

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

## Tests

After initialization, using default settings, run `node --test test-*.mjs`, `& $env:MEMORY_PYTHON -B test_quick_memory.py` and `& $env:MEMORY_PYTHON -B test_idle_isolated.py`. The integration test uses a fresh temporary database and local loopback port. Test data is retained for inspection.

See [LICENSE](LICENSE) and [NOTICE](NOTICE). No model, private configuration, or memory data is bundled.
