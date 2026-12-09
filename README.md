# codex-run-mcp

轻量、零依赖的本机 OpenAI Codex CLI 异步并发 MCP（Model Context Protocol）服务。通过 `codex_run`、`codex_wait`、`codex_cancel` 三个正交工具控制并发任务，并附带纯只读伴生 CLI `codex-run-wait`，让支持后台 shell 自动唤醒的宿主实现 0 轮询、低延迟收割。

## 特性

- **默认非阻塞并行**：`codex_run` 默认 `waitMs: 0` 立即返回 `sessionId`、`runId` 与当前并发水位 `slots`，主模型可并发启动多任务或继续本地工作；短任务也可显式传 `waitMs > 0` 单次直接拿结果。
- **按轮次精确收取**：`codex_wait` 同时支持 `sessionIds` 与精确轮次 `targets: [{ sessionId, runId }]`，即使同一会话已被 `resume` 续接新轮次，仍可从归档元数据精确取回目标轮次结果。
- **可选零轮询唤醒 CLI（`codex-run-wait`）**：纯只读监听 `sessions/`（`fs.watch` + 1 秒兜底），不触碰锁文件、不创建目录；在支持后台命令自动唤醒的宿主（如 Antigravity）中挂起单个批次守望者，任务结束即输出精简通知并退出，再由 `codex_wait({ targets, waitMs: 0 })` 收取正文。
- **无常驻 Daemon 的跨进程并发锁**：基于永久槽位文件与内核 `flock(2)` 控制多会话全局并发上限（Linux 调 `flock`，macOS 调内置 `/usr/bin/perl`），并对单会话加锁防止并发续接；进程异常崩溃由内核自动解锁。
- **三工具自解释与纠偏**：合并状态轮询、批量等待（`any` / `all`）、结果收取与最近历史找回到 `codex_wait`；在 `initialize` 返回简明 `instructions`，活跃项提供 `sinceUpdateSec`，参数校验合并提示缺失字段、未知字段与常见别名纠偏。
- **有界解析与输出裁剪**：JSONL 流在 `JSON.parse` 前按 2 MiB 行上限截断保护内存；完整回答经 Codex `-o` 归档到 `outputs/<runId>.md`，批量内联按水填充均分预算并附带绝对 `outputPath`。
- **完整生命周期与压缩支持**：支持同会话续接与切换模型（`codex exec resume`）、独立总时限与空闲看门狗（含 rollout 活性监测）、可选短上下文与自动压缩参数覆盖、进程组优雅终止。

## 环境要求

- Linux（需 util-linux `flock`）或 macOS（使用系统自带 `/usr/bin/perl` 执行内核 `flock(2)`，无需额外安装）
- Node.js `>= 24`（纯内置模块，零第三方 npm 依赖）
- 本地已安装并完成认证的 Codex CLI（支持 `codex exec resume --json -o`）

## 快速开始

克隆仓库并按需复制配置模板：

```bash
git clone https://github.com/WncFht/codex-run-mcp.git
cd codex-run-mcp
cp config.example.json config.json
```

在 MCP 客户端配置（如 Antigravity / Claude Code 的 `mcp_config.json`）中注册 stdio 服务：

```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["/abs/path/to/codex-run-mcp/server.mjs"],
      "env": {
        "CODEX_MCP_CONFIG": "/abs/path/to/codex-run-mcp/config.json"
      }
    }
  }
}
```

也可在目录内执行 `npm link` 后直接使用 `codex-run-mcp`（MCP 服务）与 `codex-run-wait`（伴生唤醒 CLI）。

## 工具接口

| 工具 | 作用 | 常用参数 |
| --- | --- | --- |
| `codex_run` | 启动新任务或续接已完成会话（默认非阻塞立即返回） | `prompt`（必填）、`cwd`（新建必填）、`model`、`reasoningEffort`、`permission`、`sessionId`（续接用）、`label`、`waitMs`（默认 `0`）、`timeoutMs` |
| `codex_wait` | 查状态、批量等待与收取结果；省略 `sessionIds` 与 `targets` 时查全部活跃任务 | `targets`（`[{ sessionId, runId }]`，与 `sessionIds`/`recent` 互斥）、`sessionIds`、`mode`（`"any"` \| `"all"`，默认 `"any"`）、`waitMs`（默认 `120000`，`0` 为瞬时轮询）、`includeOutput`（默认 `true`）、`recent`（`0..20`，找回最近完成会话） |
| `codex_cancel` | 中止指定会话的当前轮次并确认退出释放槽位 | `sessionIds`（必填非空数组） |

典型并发流程：

1. 连续调用 `codex_run` 启动 2–5 个独立任务，立即拿到各任务的 `(sessionId, runId)` 与当前 `slots: { active, limit }`。
2. 主模型先完成自己的独立工作，期间无需空轮询；需要时可用 `codex_wait({ waitMs: 0, includeOutput: false })` 瞬时查看 `phase`、`step`、`sinceUpdateSec` 与最新 240 字 `preview`。
3. 准备收取结果时调用 `codex_wait({ targets: [{ sessionId, runId }, ...], mode: "any", waitMs: 120000 })`，谁先完成先返回谁的 `output`；超时后 `waitExpired: true`，后台任务继续执行。
4. 需要追问或升级模型时，传原 `sessionId` 与新 `prompt`（及可选新 `model`）再次调用 `codex_run`。

## 伴生唤醒 CLI（`codex-run-wait`）

对于动辄 10–70 分钟的长任务，若宿主支持后台 shell 命令退出时自动唤醒（例如 Antigravity 的 `run_command`），可用 `codex-run-wait` 替代周期性轮询，实现 **0 轮询、0 中间上下文消耗、秒级收割**：

```bash
codex-run-wait --data-dir /abs/path/to/data-dir --mode any --timeout-sec 1800 \
  codex_aaaaaaaaaaaaaaaa:run_1111111111111111 \
  codex_bbbbbbbbbbbbbbbb:run_2222222222222222
```

- **推荐用法**：每个逻辑批次只挂 **1 个** 后台 `codex-run-wait`；`--mode any` 返回后一次消费全部 `ready` 项，再仅对剩余 `pending` 项重挂。
- **只发通知、不吐正文**：stdout 只打印一条有界 JSON（含 `reason`、`ready`、`pending`、`waitExpired`），避免被宿主截断破坏 JSON；唤醒后调用一次 `codex_wait({ targets, waitMs: 0 })` 收取完整正文与 `outputPath`。
- **纯只读与快速失败**：不创建目录、不触碰锁文件；数据目录优先取 `--data-dir` > `CODEX_MCP_DATA_DIR` > `CODEX_MCP_CONFIG` 中的 `dataDir` > 默认 XDG 目录。
- **退出码**：`0` 表示条件满足（`reason: "ready"`）或等待到期（`reason: "timeout"`，此时回 MCP `codex_wait` 核实活状态或恢复 `stale`）；`2` 表示参数错误或数据目录不可读；`3` 表示目标不存在（`reason: "not-found"`，避免错目录被误判为完成）。

## 配置与环境变量

所有默认值见 [config.example.json](config.example.json)。未设置 `CODEX_MCP_CONFIG` 时读取同目录 `config.json`，不存在则回退内置中性默认值。

| 环境变量 | 说明 |
| --- | --- |
| `CODEX_MCP_CONFIG` | 自定义 JSON 配置文件路径。 |
| `CODEX_MCP_DATA_DIR` | 运行时数据目录（含 `slots/`、`sessions/`、`outputs/`、`abort/`），默认 `$XDG_STATE_HOME/codex-run-mcp` 或 `~/.local/state/codex-run-mcp`。 |
| `CODEX_MCP_ALLOWED_ROOTS` | 可选，按 `:` 分隔的允许工作目录白名单，覆盖配置中的 `allowedRoots`；为空时不限制根目录。 |
| `CODEX_HOME` | Codex CLI 配置与 rollout 目录，默认 `~/.codex`。 |

核心配置项：

| 配置项 | 默认示例 | 说明 |
| --- | --- | --- |
| `allowedRoots` | `[]` | 允许的 `cwd` 根目录白名单；空数组不限制。 |
| `models` / `defaultModel` | `[]` / `""` | 非空时注入 schema 枚举并严格校验；为空时允许任意模型或沿用 `~/.codex/config.toml`。 |
| `efforts` / `defaultEffort` | `["low","medium","high","xhigh"]` / `"medium"` | 允许的 `reasoningEffort` 与默认值。 |
| `permissions` / `defaultPermission` / `permissionCeiling` | `["read-only","workspace-write","danger-full-access"]` / `"danger-full-access"` / `"danger-full-access"` | 合法权限、默认值与硬上限。默认 `danger-full-access` 以保留完整联网（`curl`、文献检索、`git`）与跨目录读写能力，避免 `workspace-write` 静默断网；调用时仍可显式传 `permission: "read-only"` 或 `"workspace-write"` 降权，或在 `config.json` 将 `permissionCeiling` 收紧为 `"workspace-write"`。 |
| `codexConfig` | `{}` | 可选的通用 Codex CLI `-c key=value` 透传字典（支持字符串、布尔、数字、数组），例如 `{ "web_search": "live" }` 或 `{ "sandbox_workspace_write.network_access": true }`。透传参数位于核心安全参数之前，不会覆盖当次调用解析出的 `model`、`sandbox_mode`、`approval_policy`。 |
| `maxConcurrent` | `5` | 跨会话共享的最大并发任务槽数。 |
| `defaultWaitMs` / `maxWaitMs` | `120000` / `150000` | `codex_wait` 默认与最大单次阻塞等待时长（毫秒）。 |
| `timeoutMs` / `idleTimeoutMs` | `7200000` / `900000` | 单轮总时限（2 小时）与无活动看门狗（15 分钟）；超时与失败均保留 `codexThreadId` 与部分正文。 |
| `modelContextWindow` / `autoCompactTokenLimit` / `autoCompactTokenLimitScope` | `null` / `null` / `""` | 为正整数时显式传给 Codex 锁定上下文窗口与自动压缩阈值；为 `null` 时沿用 Codex 配置。 |
| `maxInlineOutputChars` / `maxBatchInlineChars` | `12000` / `24000` | 单条与整批内联正文上限；超限时返回首尾片段与完整 `outputPath`。 |

## 项目结构与测试

```text
├── LICENSE              # MIT 协议
├── package.json         # ESM 与 codex-run-mcp / codex-run-wait 入口定义
├── config.example.json  # 中性示例配置
├── server.mjs           # MCP stdio JSON-RPC 服务与 3 工具路由
├── store.mjs            # 配置加载、flock 双锁、轻量状态与输出归档
├── run-reader.mjs       # 纯只读按轮次状态读取与可读性校验
├── wait.mjs             # 零依赖只读伴生唤醒 CLI（codex-run-wait）
├── runner.mjs           # Codex CLI 执行器、有界 JSONL 解析与双看门狗
└── test.mjs             # 离线多进程确定性测试集（20 项）
```

运行全部离线回归测试（不调用外部模型 API）：

```bash
npm test
```

## 边界说明

- 默认权限为 `danger-full-access` 且 `approval_policy="never"`，使后台 Codex 具备与本机直接运行 `codex` 一致的完整联网与读写能力；如需在受限环境运行，可在 `config.json` 中收紧 `permissionCeiling` / `defaultPermission`（例如改为 `workspace-write` 或 `read-only`）并配置 `allowedRoots`。
- 单独终止或重挂 `codex-run-wait` 不会影响后台 Codex worker；但 MCP 服务本身收到 stdin EOF、`SIGINT` 或 `SIGTERM` 时会优雅终止本进程启动的 Codex 进程组（`SIGTERM` 2 秒后升级 `SIGKILL`）并释放锁。
- 若服务进程遭遇不可捕获的 `SIGKILL`，内核会自动释放锁，下次由 MCP `codex_wait` 查询或续接时该会话恢复为 `stale`；纯只读的 `codex-run-wait` 会在 `--timeout-sec` 到期后退出并提示回 MCP 核实。脱离父进程组的孤儿 Codex 子进程可能仍存活。
- 数据目录所在文件系统必须支持内核 `flock` 与同目录原子 `rename`。

## 相关参考

- [openai/codex](https://github.com/openai/codex)：OpenAI Codex CLI 本体，本服务底层通过 `codex exec --json` 与 `codex exec resume` 驱动。
- [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)：OpenAI 官方面向 Claude Code 的 Codex 集成插件，参考了其异步任务状态机与取消/结果分离设计。
- [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)：早期外部子智能体 MCP 桥接的灵感来源；本项目在此基础上彻底重写为零依赖、面向并发与长任务的精简独立实现。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 协议规范及异步 Tasks（SEP-1686）生命周期设计参考。

## License

[MIT](LICENSE)
