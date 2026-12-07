# Search Wiki

**强模型提问，子代理调研，结果经程序核对出处后沉淀成所有 session 共用的项目 Wiki。**

> **English summary.** Search Wiki is a zero-dependency MCP server and CLI for AI coding agents (Codex, Claude Code, Antigravity, etc.). Instead of letting your main agent burn context grepping through large repositories and experimental logs, it delegates read-only research and note ingestion to a lightweight subagent over MCP. Search Wiki itself calls no external LLM API and needs no API keys: it supplies context hints and data shapes, executes sandboxed `ripgrep` tools with secret redaction, programmatically verifies every quote and number against source files, tracks drift when files change, and maintains a plain-file shared wiki (`.searchwiki/`) usable across parallel sessions.

---

## 核心思路

```text
主 Agent（强模型）
  │  1. 派子代理查一个问题 / 写完笔记后派它执行 build
  ▼
searchwiki 子代理（轻量模型，仅开放 searchwiki MCP 只读工具）
  │  2. 调用 search / build 拿到编号与线索 → grep / glob / ls / read → submit / submit_facts
  ▼
Search Wiki MCP 服务（本地纯 Node.js，零外部依赖、无需 API Key）
  │  3. 范围隔离与打码 · 数值排序 · 数据样例探测 · 逐字引用与数字核对 · 过期/漂移检测
  ▼
.searchwiki/（普通 JSON + Markdown 文件，所有 session 共用）
```

- **不调用模型，不配 API Key**：需要推理的步骤（决定搜什么、读懂文档、组织结论、抽事实）由客户端里的 `searchwiki` 子代理通过 MCP 工具分步完成；程序负责给线索、执行检索、核对出处、存储和失效检测。
- **出处与数字机械核对**：每条断言与事实的 `quote` 必须在源文件里逐字存在，行号由程序自动纠正，断言里的数字必须在原文附近找得到（支持四舍五入容差）。核对不过的不入库。
- **自动发现结论过时（Drift Detection）**：不仅检查引用原文有没有改，还会重跑当时用过的检索式、重排按数值排序的检索式（第一名换了即判定过时），并对现状/比较/列全类问题执行 TTL 兜底。
- **跨 session 共享，无数据库**：词条、事实、标记和页面全部存为 `.searchwiki/` 下的普通文件，支持多进程原子写入与轻量文件锁。

---

## 环境要求

- **Node.js >= 22**（零第三方 npm 依赖）
- **ripgrep (`rg`)**（若不在 `PATH` 中，可用环境变量 `SW_RG` 指定路径）
- 可选：`git`（当项目是 git 仓库时自动遵守 `.gitignore`）

---

## 快速开始

### 1. 安装

```bash
git clone https://github.com/Anchorite-no/searchwiki.git
cd searchwiki
npm link
```

安装后可用 `sw` 或 `searchwiki` 命令（不想全局链接也可直接运行 `node <路径>/bin/sw.mjs`）。

### 2. 在目标项目中一键接入

进入你的项目根目录，按使用的客户端选择参数（可同时传，重复运行幂等）：

```bash
# 仅初始化 .searchwiki/config.json 与 .git/info/exclude
sw init

# 接入 Codex（注册全局 MCP + 安装 ~/.codex/agents/searchwiki.toml + 写入 AGENTS.md）
sw setup --codex

# 接入 Claude Code（写入 .mcp.json + 安装 .claude/agents/searchwiki.md + 写入 AGENTS.md）
sw setup --claude

# 两者同时接入，并指定子代理模型名
sw setup --codex --claude --model <your-fast-model>
```

也可以使用自定义配置模板（仓库 `examples/` 下提供了通用项目与高密度实验/算子优化项目两份示例）：

```bash
sw setup --claude --config examples/general-repo.config.json
```

> **提示**：Codex 的全局配置注册带有 `--only-enabled`，只在项目根目录存在 `.searchwiki/config.json` 时暴露工具、不会触碰未启用项目。接入后请新开客户端会话以加载新安装的子代理角色文件。

### 3. 手动接入其他 MCP 客户端

任何支持 stdio 的 MCP 客户端（如 Antigravity 等）均可通过以下配置接入：

```json
{
  "mcpServers": {
    "searchwiki": {
      "command": "node",
      "args": ["/path/to/searchwiki/mcp.mjs", "--only-enabled"]
    }
  }
}
```

如果客户端通过 MCP `roots/list` 提供工作区路径，服务端会自动切换到第一个启用了 `.searchwiki/config.json` 的目录；也可以通过环境变量 `SW_ROOT`（项目根）和 `SW_HOME`（Wiki 存储目录）显式指定。

---

## 工具与命令

### MCP 工具

**供 `searchwiki` 子代理分步调用（8 个）**：

| 工具 | 作用 |
| --- | --- |
| `search(question, fresh?, thorough?)` | 查一个问题。命中有效词条直接返回；否则返回 `ticket` 编号与调研材料（规则、项目说明、数据样例、相近旧结论、Wiki 相关事实） |
| `grep`、`glob`、`ls`、`read` | 调研中使用的只读工具（均需带 `ticket`），经过安全范围校验与敏感信息打码；`grep` 支持按数值升/降序排列 |
| `submit(ticket, answer, claims, gaps)` | 提交调研结论与出处，由程序逐条核对后存为词条并返回最终文本 |
| `build()` | 增量扫描变动文档；有新内容时返回 `ticket` 与第一段新增行（带上下文和可能被取代的旧事实） |
| `submit_facts(ticket, facts)` | 提交该段抽取的事实，逐条核对后入库，并返回下一段或本批汇总 |

**主 Agent 或任意调用方均可直接使用（3 个，不涉及子代理）**：

| 工具 | 作用 |
| --- | --- |
| `open(id)` | 查看词条全文：逐字引用、用过的检索式、读过的文件及被剔除断言 |
| `page(name?)` | 查看对象页面（该对象的全部事实，按发生时间倒序）；不传 `name` 时列出所有页面 |
| `flag(id, reason)` | 标记词条（`w-`）或事实（`f-`）有误或过时 |

### 命令行（`sw`）

```bash
sw init [--config <模板>] [--force]             # 初始化配置与 git 排除
sw setup [--codex] [--claude] [--model <名>]    # 一键接入客户端与 AGENTS.md
sw mcp [--only-enabled]                         # 以 stdio 启动 MCP 服务
sw search <问题>                                # 仅查询已有有效词条（不调研）
sw open <w-编号>                                # 查看词条全文
sw build                                        # 查看还有多少文件待收录
sw page [页面名]                                # 查看页面或列出所有页面
sw flag <编号> <原因>                           # 标记词条或事实有误
sw list                                         # 列出所有词条
sw lint                                         # 重新核对所有词条引用
sw rebuild                                      # 从 JSON 重建 wiki/ 下全部 Markdown
sw patrol [--all]                               # 只读巡检：列出过时词条、待复核状态性事实与碎片页面
sw confirm <f-编号>... [说明]                   # 标记状态性事实经复核仍然成立
sw usage [--hours <小时数>]                     # 统计最近一段时间的调用与命中情况
```

均支持 `--root <目录>` / `--home <目录>`（或环境变量 `SW_ROOT` / `SW_HOME`）。

---

## 配置说明

配置文件位于 `<项目根>/.searchwiki/config.json`（所有字段均可选）：

```json
{
  "map": "docs/ 是架构文档；notes/ 记录实验结论；benchmarks/*/summary.json 是原始指标。",
  "deny": ["^private/", "chat"],
  "buildInclude": ["docs/**/*.md", "notes/**/*.md"],
  "rounds": 3,
  "respectGitignore": true,
  "checkNewHits": true,
  "grepSort": true,
  "dataShapes": true,
  "pageTypes": [
    { "type": "主题", "hint": "一个机制或设计方案" },
    { "type": "模块", "hint": "具体模块或服务名" },
    { "type": "未解问题", "hint": "尚未解决的问题", "single": true },
    { "type": "决定", "hint": "已敲定的约定与取舍", "single": true }
  ]
}
```

核心字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `map` | `""` | 几行项目导航说明，在每次调研开始时交给子代理 |
| `deny` | `[]` | 额外排除路径正则（叠加在通用安全黑名单之上） |
| `respectGitignore` | `true` | 是否遵守项目的 `.gitignore` |
| `rounds` | `3` | 查找上限基数（子代理模式下折算为 `rounds * 4` 次工具调用；`thorough` 详查为 `(rounds + 2) * 4`） |
| `grepSort` | `true` | 允许 `grep` 按命中中的数值排序，避免模型人工比较几十上百行数字 |
| `dataShapes` | `true` | 自动探测项目里成批出现的同类文件结构，把样例开头随问题交给子代理 |
| `checkNewHits` | `true` | 命中旧词条时重跑当时检索式，检测是否出现新命中 |
| `negativeTtlSec` | `600` | 「未查到」词条的有效时长（秒） |
| `stateTtlSec` | `1800` | 问现状/最值/列全类词条的兜底重查周期（秒） |
| `buildInclude` | `["**/*.md"]` | `build` 扫描收录的文件通配符 |
| `pageTypes` | 通用 5 类 | 对象页面分类；支持 `single: true`（整类合并单页）与 `names: [...]`（固定名单）以防页面碎片化 |

---

## 安全边界与核对机制

- **三道只读隔离**：所有工具与引用核对必须经过 `Scope`：禁止越出项目根（含符号链接/目录联接与 Windows 特殊路径）、内置通用敏感文件黑名单（`.git`、`.state`、`.env*`、密钥/证书、`credentials`、`auth.json` 等）、遵守 `.gitignore`；且 Wiki 自身目录不可被检索，杜绝循环引用。
- **输出打码**：返回给子代理的检索内容与数据样例统一经过 `redact()`，对常见 API Key、JWT、Bearer Token、密码字段与私钥块打码。
- **时态感知**：自动从正文、上层标题或路径提取事实发生日期；对带「目前、当前、最快、latest」等状态性字眼的事实显式标注「截至某日的说法」，并在 `sw patrol` 中列出同页面出现更新事实的旧状态供人工 `flag` 或 `confirm`。

---

## 目录结构

启用后会在项目根目录生成 `.searchwiki/`（已被写入 `.git/info/exclude`，不污染项目 git）：

```text
.searchwiki/
  config.json         项目配置
  entries/<w-id>.json 词条 JSON 本体
  sources/*.json      各源文件收录状态与抽取出的事实
  marks/<f-id>.json   事实标记（被取代 / 被标误 / 已复核）
  wiki/               自动生成的只读 Markdown 视图（index.md、pages.md、pages/*.md），可用 sw rebuild 重建
  pending/            并发调研与收录的临时文件锁
  shapes.json         自动探测的数据样例缓存
  log.jsonl           操作日志（供 sw usage 统计）
```

---

## 编程接口与基准评测

除 MCP 服务外，也可在 Node.js 中直接嵌入 `Engine`（传入自定义 `chat` 函数）：

```js
import { Engine } from 'searchwiki';

const eng = new Engine({ root: '/path/to/repo', chat: myChatFn });
const res = await eng.search('缓存失效策略是如何设计的？');
```

仓库内置了可复现的合成项目生成器与自动判分基准（详见 [docs/benchmarks.md](docs/benchmarks.md)）：

```bash
# 生成含 5 类典型陷阱的合成项目与标准答案
node eval/synth.mjs --out /tmp/sw-bench/project

# 使用任意 OpenAI 兼容端点跑分（支持 --drift 测试项目变更后的过期检测）
SW_LLM_URL="https://api.openai.com/v1/chat/completions" \
SW_LLM_KEY="$OPENAI_API_KEY" \
SW_LLM_MODEL="gpt-4o-mini" \
node eval/bench.mjs --dir /tmp/sw-bench --run base --repeat 3 --drift

# 零模型检查真实项目上子代理第一步拿到的上下文长度与内容
node eval/mcp-live.mjs --root /path/to/repo --home /tmp/sw-home --q "你的问题"
```

---

## 已知限制

- **核对保证「写的有出处」，不保证「没漏」**：比较/列全类问题若检索式没覆盖到某个文件，仍可能漏项；程序会依赖数值排序、数据样例和 `gaps` 尽量缓解，但无法证明全局完备。
- **子代理可能跳过 `submit`**：程序能校验提交上来的内容，无法强制模型一定调用 `submit`；接入说明里约定主 Agent 检查返回首行 `[w-…]` 以识别未核对回复。
- **子代理上下文开销**：每次工具调用都会由客户端重新携带对话上下文，批量 `build` 较耗订阅额度，建议为 `searchwiki` 子代理单独指定轻量快速模型。
- **不支持二进制与超大文件**：单文件上限 5 MB，二进制文件与被 `.gitignore` 排除的文件不在可查范围内。
- **仅基于落盘文件**：对话里口头修改但尚未写入笔记或代码的约定不会被检索到；返回结果中的每条出处均带日期供主 Agent 自行判断新旧。

---

## 测试

全套测试不联网，覆盖范围隔离、只读工具、引用与数字核对、Wiki 存储、漂移检测、巡检、子代理会话、MCP 协议、CLI 与多进程压力测试：

```bash
npm test
```

内置 143 处关键保护的变异测试（Mutation Testing）以验证测试本身的有效性：

```bash
# 快速核对 143 处变异锚点是否与当前源码一一对应（约 1 秒）
npm run test:mutate-check

# 运行全部或部分变异测试（会占用较高 CPU）
node test-support/mutate.mjs --only 范围
```

---

## License

[MIT](LICENSE)
