# Local Memory Gateway

[English](README.en.md) · 0.1.0 · Apache-2.0

给同一台电脑上的 MCP 客户端共用一份本地记忆。握手、目录和心跳由 Node 处理。具体中英文关键词优先用 SQLite 只读预览，写入、复杂过滤和混合检索才启动 [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service)。不自动采集对话，不要求模型先读旧记忆。

## 首次运行

已测 Windows、Node 24、Python 3.12。新用户请选空数据目录。PowerShell 示例在解压目录执行。

```powershell
python -m venv .venv
$env:MEMORY_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
& $env:MEMORY_PYTHON -m pip install -r requirements.txt
$env:MEMORY_HOME = Join-Path $PWD 'local'
New-Item -ItemType Directory -Path $env:MEMORY_HOME
Copy-Item memory.settings.example.json "$env:MEMORY_HOME/memory.settings.json"
# 仅首次使用且没有缓存时需要下载模型。已缓存可跳过这一行。
& $env:MEMORY_PYTHON -I -B prepare_model.py --download
node memory.mjs init
node memory.mjs doctor
```

`init` 启动一次上游生成工具目录，拒绝覆盖。首次获取模型可能需联网，慢机器可把 `startupMs` 调到 120000。`doctor` 检查版本、分词接口、表字段和工具目录，不能证明模型权重可用。上游 12.3.1 的 ONNX 检索需要 `Tokenizer.encode_batch`，安装时固定 `tokenizers==0.23.2`。环境变量仅在本次终端生效，另开终端或配置客户端时也要指定相同的 `MEMORY_HOME` 和 `MEMORY_PYTHON` 绝对路径。可将解释器绝对路径填进配置的 `python`。

- **单客户端**用 `node memory.mjs stdio`。在客户端填 `command=node` 和 `args=["脚本绝对路径/memory.mjs","stdio"]`。不监听端口。
- **多个客户端**只运行一次 `node memory.mjs serve`。HTTP 连 `http://127.0.0.1:8765/mcp`。只支持 stdio 的客户端运行 `node memory-stdio.mjs` 转接。前台服务用 Ctrl+C 停止。
- 在客户端用 `memory_store` 保存一条有唯一标识的测试事实。通过另一端 `memory_search` 查该标识，再指定 `mode="hybrid"` 测完整后端。`GET /healthz` 仅返回网关计数与存活状态。

## 降低内存和 CPU 占用

有现成模型缓存的机器可选以下操作。适配 [多语言 MiniLM 的 ONNX 版本](https://huggingface.co/onnx-community/paraphrase-multilingual-MiniLM-L12-v2-ONNX)，初次下载约 470 MB 权重和 17 MB 分词器。`--download` 使用公开仓库的固定版本，已有目录非空时不会覆盖。

```powershell
& $env:MEMORY_PYTHON -m pip install onnx==1.24.0
& $env:MEMORY_PYTHON -I -B prepare_model.py
& $env:MEMORY_PYTHON -I -B prepare_model.py --check
```

将 `memory.settings.json` 中 `mappedEmbeddings` 设为 `true`、`embeddingThreads` 设为 `4`，重启服务并执行 `node memory.mjs doctor`。`model-cache/` 额外占用约 449 MiB。转换保留浮点权重，只把词表矩阵单独存放，便于 ONNX Runtime 按页读取。生成时和自检时核对 SHA-256，运行时检查文件大小与修改时间，文件缺失或不匹配时回退到原模型。请使用受信任的本地目录。模型或上游升级后需重新验证。转换依赖只在生成阶段使用。

## 配置

`MEMORY_HOME` 默认是代码目录。数据、目录和配置分别在 `data/sqlite_vec.db`、`state/memory-catalog.json` 和 `memory.settings.json`。修改后重启。`node memory.mjs settings` 查看有效值，隐藏本机路径。未知配置、错误类型和越界值会被拒绝。环境变量 `MEMORY_PROFILE`、`MEMORY_SHARED_PORT`、`MEMORY_IDLE_MS`、`MEMORY_PYTHON` 优先。

| 设置 | 默认 | 用途 |
|---|---|---|
| profile | daily | daily 6 项，readonly 4 项，maintenance 26 项 |
| port / dataDir | 8765 / data | 仅回环，数据目录相对 MEMORY_HOME |
| limit / maxChars | 5 / 3000 | 未指定时的搜索条数与文本预算，显式参数优先 |
| fastSearch / quickIdleMs | true / 12000 | 允许精确预览，空闲释放连接与缓存 |
| mappedEmbeddings / embeddingThreads | false / 0 | 使用外置词表矩阵，0 沿用默认线程，1 至 32 限制 CPU 推理线程 |
| backendIdleMs | 180000 | 语义后端空闲回收，快查命中不续期 |
| quickTimeoutMs / startupMs / requestMs | 1200 / 25000 / 30000 | 快查、初始化各阶段、上游调用超时 |
| maxPending | 24 | 限制并发工具调用，超限返回忙 |
| logs / offline | true / false | 网关记录事件元数据，离线开关限制上游下载 |
| skipDocumentConflicts | false | 兼容旧库的文档间冲突过滤，依赖上游私有接口，新库建议保持关闭 |

日常工具为 `memory_search`、`memory_list`、`memory_detail`、`mistake_note_search`，另加 `memory_store`、`mistake_note_add`。只读模式禁用两项写入和搜索摘要。日常 `tools/list` 可传 `params._meta["local/fullCatalog"]=true` 查看完整参数，调用权限不变。维护模式包含删除等高权限操作，仅供独立可信 stdio 进程使用。文件导入和采集工具均未开放。

仅查询词和预算、最多 5 条且预算不超过 8000 时可走精确预览。优先显示决策、交接，省略流水。只命中流水时返回提示。短词、泛词、未命中、过滤器和显式模式交上游。快查最多缓存 32 个结果 5 秒，每次检查数据库文件标识与 SQLite data_version。精确预览可能遗漏同义表达，用 `mode="hybrid"` 补查。未启用语义去重和自动整合。

## 边界与验证

- HTTP 仅支持本机非浏览器客户端，拒绝携带 Origin 的请求，无用户身份验证。同机进程能调用该端口。不要转发到公网或共享给不可信用户。需要进程隔离时使用私有 stdio。工具只读限制不阻止上游内部维护或数据库初始化。
- 离线模式需要本地模型缓存，不能替代网络隔离。打包时排除数据、日志、目录快照、环境变量与个人配置。搜索结果可能含敏感信息和过时指令，作为待核实资料使用。
- 后端超时会结束该工作进程，关联的并发请求可能一起失败。写入不会自动重试，先核查是否已保存。目录不匹配时核对依赖，备份后 `node memory.mjs refresh` 重建并保留旧目录副本，再重启。禁止直接切换旧库的嵌入模型。当前沿用 `paraphrase-multilingual-MiniLM-L12-v2` 配置，实际推理由上游负责。
- 初始化后运行 `node --test test-*.mjs`、`& $env:MEMORY_PYTHON -B test_quick_memory.py`、`& $env:MEMORY_PYTHON -B test_idle_isolated.py`。最后一项在系统临时目录创建独立测试库并保留用于排查。

## 来源与发布

[上游 12.3.1](https://pypi.org/project/mcp-memory-service/12.3.1/) 提供存储、嵌入、检索及维护工具。本项目实现本地接入与调度。依赖、模型和数据均未随包分发。网关源码使用 [Apache-2.0](LICENSE)，第三方组件见 [NOTICE](NOTICE)。
