# kook-agy-bridge

零第三方依赖的 **KOOK ↔ Antigravity (Gemini) & OpenAI GPT Image** 单频道聊天桥接守护程序，基于原生 Node.js（ESM）构建，内置 **Fail-Closed 工具安全沙箱**、纯 Node Office 文档解析、离线 SVG 渲染和双引擎 AI 生图。

## 核心特性

- **零外部 npm 依赖**：完全基于 Node.js 20+ 原生模块（`http`、`zlib`、`crypto`、`child_process`、`WebSocket`），`git clone` 即可运行和测试。
- **单频道免 `@` 群聊 & 独立会话管理**：
  - 按用户维护独立对话上下文，互不串台。
  - 单会话上限 30 轮 / 闲置 55 分钟自动归档清理；热进程池上限 2 个、闲置 15 分钟自动回收以降低常驻内存。
  - 自动解析引用回复上下文（含被引用消息的文字、图片和文件，支持补查已编辑消息）。
  - 支持 `#` / `＃` 前缀忽略群内人类正常聊天（0 额度消耗）。
- **多模态输入与纯 Node 文档解析**：
  - 支持接收图片（PNG/JPG/GIF/WEBP）、PDF、Word（`.docx`）、Excel（`.xlsx`）及 30+ 种文本/代码文件（自动识别 UTF-8 / GB18030 / UTF-16）。
  - 内置纯 Node ZIP 中央目录解包器与增量字符预算控制，防范 ZIP 炸弹与超大表格内存膨胀。
- **双引擎 AI 生图 / 改图**：
  - 默认集成 **OpenAI GPT Image**（通过独立 `codex exec` 调用，支持文生图、最多 3 张参考图改图、原生透明底 PNG）。
  - 保留 **Nano Banana**（`image-generator`）备用引擎，管理员可通过 `/img gpt | nano` 热切换或在对话中按需指定。
- **安全沙箱与稳定性设计**：
  - **Fail-Closed `PreToolUse` 安全钩子**（`sandbox/.agents/guard-hook.mjs`）：严格白名单控制工具与路径，禁止执行终端命令，禁止读取 `media/` 与 `bot-workspace/` 之外的本机文件。
  - **网络与出站防护**：严格校验 IPv4 / 完整 IPv6 私网段防 SSRF；KOOK 附件下载强制锁定官方 CDN 域名；日志自动脱敏 URL 查询参数、按 5 MB 轮转；输出按 Unicode 字符边界（保护 Emoji）安全分段。
  - **高可靠通信**：KOOK WebSocket 断线重连与乱序 `sn` 缓冲重排；单实例端口锁与本地管理 IPC；每轮独立媒体配额与轮次 ID 校验防止迟到结果串发；429 限流自动熔断冷却。

## 系统架构

```mermaid
flowchart LR
    KOOK["KOOK 文字频道 (WebSocket / REST API)"]
    Bridge["Bridge Service (standalone-daemon.mjs)"]
    Ingest["Media & File Ingest (CDN 校验 / 纯 Node ZIP 解析)"]
    Runner["AgyRunner 热进程池 (Max 2 Workers)"]
    Sandbox["Fail-Closed 沙箱 (guard-hook.mjs + MCP Server)"]
    Gemini["Antigravity CLI (Gemini)"]
    Codex["Codex CLI (GPT Image, 可选)"]

    KOOK <--> Bridge
    Bridge --> Ingest
    Bridge --> Runner
    Runner --> Sandbox
    Sandbox --> Gemini
    Sandbox -->|web_fetch / svg / workspace / bot_info| Bridge
    Sandbox -->|kook_generate_gpt_image| Codex
```

## 目录结构

```text
kook-agy-bridge/
├── src/
│   ├── standalone-daemon.mjs   # 精简常驻守护入口（支持热重启与父进程看门狗）
│   ├── bridge-service.mjs      # 核心调度、命令路由、单实例锁与本地 IPC 服务
│   ├── agy-runner.mjs          # Antigravity CLI 热进程池、会话管理与限流熔断
│   ├── kook-client.mjs         # KOOK WebSocket 客户端（心跳、重连、乱序 sn 缓冲）
│   ├── codex-image.mjs         # GPT Image 调用封装（参考图路径安全校验与临时产物清理）
│   ├── file-ingest.mjs         # 零依赖 DOCX/XLSX/PDF/多编码文本解析器
│   ├── media.mjs               # KOOK 消息解析、IPv4/IPv6 SSRF 防护与媒体定时清理
│   ├── svg-render.mjs          # SVG 清洗与无头浏览器离线 PNG 渲染 + 工作区清理
│   ├── web-fetch-safe.mjs      # SSRF 安全的网页正文抓取器
│   ├── text-format.mjs         # Markdown 剥离、脱敏、KMarkdown 转义与 Emoji 安全切分
│   ├── mcp-web-image.mjs       # 提供给沙箱 Worker 的 6 个受限 MCP 工具
│   ├── mcp-kook-daemon.mjs     # 交互式 CLI 挂载用 MCP 入口
│   └── paths.mjs               # 环境变量与相对路径配置中心
├── sandbox/
│   └── .agents/
│       ├── guard-hook.mjs      # Fail-Closed PreToolUse 安全拦截钩子
│       ├── hooks.json          # 沙箱钩子配置
│       └── plugins/kook-web-image/
├── plugin/                     # Antigravity 插件清单（交互模式挂载用）
├── scripts/
│   └── launch-lite.cmd         # Windows 精简模式一键启动脚本（支持退出码 75 热重启）
├── test/
│   └── kook-bridge.test.mjs    # 26 个单元与端到端集成测试
├── config.example.json         # 配置文件模板
└── AGENTS.example.md           # KOOK 纯文本频道规则模板
```

## 频道斜杠命令

所有指令均在桥接层拦截执行，**不消耗 AI 额度**：

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/reset` | 所有人 | 清空自己的当前对话，下一条消息开启新会话 |
| `#内容` / `＃内容` | 所有人 | 忽略该条消息，方便频道内正常聊天不触发 AI |
| `/sta` | 管理员 | 查看运行状态、当前模型、生图引擎、活跃会话数与累计回复 |
| `/usage`（`/quota`） | 管理员 | 查询当前账号 5 小时 / 周剩余额度 |
| `/effort`（`/model`） | 管理员 | 查看或热切换思考强度：`low \| medium \| high \| xhigh` |
| `/img`（`/image`） | 管理员 | 查看 Codex 登录态或热切换默认生图引擎：`gpt \| nano` |
| `/reset all` | 管理员 | 一键清空所有用户的会话与磁盘存档 |
| `/silent` / `/active` | 管理员 | 立即开启/关闭静默模式（插队即时生效） |
| `/bind` / `/unbind` | 管理员 | 绑定或解绑当前文字频道 |

## 快速开始

### 前置要求

- **Node.js 20+**（推荐使用 Node.js 22/24，原生内置 `WebSocket` 与 `node:test`）
- 已安装并登录 **Antigravity CLI**（`agy`）
- *(可选)* 如需使用 GPT Image 双引擎生图，需安装并登录 **OpenAI Codex CLI**（`codex`）

### 配置与运行

1. 克隆仓库并准备配置文件：

```bash
git clone https://github.com/bianca1557/kook-agy-bridge.git
cd kook-agy-bridge
mkdir data
cp config.example.json data/config.json
```

2. 编辑 `data/config.json`，填入你在 [KOOK 开发者平台](https://developer.kookapp.cn/) 创建的机器人 `kookBotToken`（建议同时预设 `ownerUserId`）：

```json
{
  "kookBotToken": "你的 KOOK Bot Token",
  "channelId": "",
  "ownerUserId": "你的 KOOK 用户 ID",
  "model": "gemini-4-hydrogen-medium",
  "imageEngine": "gpt"
}
```

3. 启动精简守护进程：

```bash
npm start
# Windows 也可直接运行 scripts/launch-lite.cmd（支持自动热重启）
```

4. 在 KOOK 目标文字频道发送 `/bind` 完成单频道绑定即可开始对话。

### 常用环境变量（可选）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KOOK_BRIDGE_DATA_DIR` | `./data` | 配置、媒体缓存、状态与工作区根目录 |
| `KOOK_BRIDGE_SANDBOX_DIR` | `./sandbox` | Worker 沙箱工作目录 |
| `AGY_BINARY` | `agy` | Antigravity CLI 可执行文件路径 |
| `CODEX_BINARY` | `codex` | Codex CLI 可执行文件路径 |
| `KOOK_RESTART_EXIT_CODE` | `75` | 收到热重启信号时守护进程返回的退出码 |

## 测试与检查

所有单元测试均在隔离临时目录中运行，不依赖外部网络或真实 Token：

```bash
# 运行全部 26 项单元与集成测试
npm test

# 语法静态检查
npm run check
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
