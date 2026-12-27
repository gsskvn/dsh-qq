<p align="center">
  <img src="./assets/banner.svg" alt="@gsskvn/dsh-qq — Clean-Room QQ Official Bot Plugin for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <a href="https://gsskvn.github.io/dsh-qq/"><img src="https://img.shields.io/badge/Showcase-GitHub%20Pages-0ea5e9?style=flat-square" alt="Showcase" /></a>
  <img src="https://img.shields.io/badge/DSH-0.3.x%20%7C%200.4.x-2563eb?style=flat-square" alt="DSH 0.3.x / 0.4.x" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22-16a34a?style=flat-square" alt="Node >= 22" />
  <img src="https://img.shields.io/badge/Dependencies-0%20npm-6366f1?style=flat-square" alt="Zero npm Dependencies" />
  <img src="https://img.shields.io/badge/Tests-114%20passing-16a34a?style=flat-square" alt="Tests 114 passing" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-slate?style=flat-square" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="https://gsskvn.github.io/dsh-qq/">在线展示页</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#控制中心与热生效开关">控制中心</a> ·
  <a href="#扩展接口-ctxqq">扩展接口</a> ·
  <a href="./SPEC.md">架构规格书</a> ·
  <a href="./CHANGELOG.md">更新日志</a>
</p>

---

`@gsskvn/dsh-qq` 是一个面向 **DeepSeek Harness (DSH 0.3.x / 0.4.x)** 的**净室重写、零第三方 npm 运行时依赖、多实例** QQ 官方机器人插件。代码层内置 GIF 解码与 Edge-TTS 客户端，不硬依赖任何第三方表情包或语音插件；云端 TTS 密钥与外部表情图包目录（例如 `~/.dsh/meme-packs`）均为**可选配置**。

它将协议桥接、会话隔离、隐私模式、多模态与 GIF 拆帧、四级语音链、安全文件收发、审批桥以及侧边栏控制中心整合在一个干净、可测试、可脱敏开源的 ESM 包中。

## 核心亮点

| 能力 | 说明 |
|---|---|
| **多实例与零明文凭据** | 通过单例 `ctx.qq` Hub 支持同一宿主挂载多个机器人实例；每个实例按 `DSH_QQ_<INSTANCE>_APP_ID` / `_APP_SECRET` 隔离读取 DSH 凭据库，监听 `credentials/updated` 自动重连。 |
| **TurnID 隔离与活会话保护** | 两级 `TurnRegistry` 按具体 `turnId` 绑定并发 QQ 回合，绝不串话或劫持网页回合；`adoptLiveSession` 模式保护已绑定的网页活会话（强制禁用自动轮换与超时强杀）。 |
| **隐私模式与三层记忆** | 支持热切换 **隐私模式**（`/隐私 [开\|关]` 或侧边栏开关）：管理员私聊走 `_私聊记忆.md`，其他用户按 SHA-256 哈希物理隔离，群聊/频道绝不加载或写入私聊专属记忆。 |
| **DSH 侧边栏控制中心** | 自动挂载 `sidebar.panellist`、`main`、`settings.section` 与 `plugins.bundle.config` 四个槽位，提供 **7 个标签页**：**18 项热生效控制**（含隐私模式、颜文字开关与颜文字/表情包发送概率滑块）、**人设设定**（陪伴 / 工作助手 / 机器人三类人设自定义与模板一键填入）、状态与只读探活、记忆浏览与手动留底备份、体检诊断、图库白名单和 **快捷工具**。 |
| **原生多模态与纯 JS GIF 拆帧** | SSRF 加固下载（HTTPS 白名单 + 禁 IP/重定向 + 魔数校验），优先写入 DSH 原生 `attachments.saveImages`；内置纯 JS GIF LZW 解码器生成多帧动作序列图；支持引用与合并转发（`message_type=102`）图片提取。 |
| **四级 Fail-Soft 语音链** | `minimax → xiaomi → local → edge` 逐层兜底，内置零依赖 Edge-TTS WebSocket 客户端；入站优先 `asr_refer_text`，支持 `{file}` 模板命令；任何原因未发出语音均**强制退回纯文字**，不吞字。 |
| **双向安全文件收发** | 自动下载入站文件至指定目录（防路径穿越与 Windows 保留名）；`qq_send_file` 工具与快捷发送接口强制校验 `cwd` + `allowedSendDirs`、真实路径、禁软链/硬链及 30MB 上限。 |
| **运维闭环与离线急救** | Fail-Closed ACL 与限流、QQ 内联审批按钮、宿主直拦斜杠命令、统一出站清洗链、零依赖离线 CLI `scripts/doctor.mjs` 与全量隐私扫描 `scripts/check-privacy.mjs`。 |

## 消息处理链路

```mermaid
flowchart LR
    QQ["QQ Gateway WS"] --> R["Router & 5层@检测"]
    R --> A["ACL (Fail-Closed)"]
    A --> S{"斜杠 / 审批?"}
    S -- "是" --> H["宿主直拦执行"]
    S -- "否" --> B["Batcher & 入站聚合\n(引用/转发/GIF/ASR/文件/记忆)"]
    B --> T["TurnRegistry\n(TurnID 严格隔离)"]
    T --> D["DSH Agent"]
    D --> O["Outbound & 副作用\n(记忆/贴纸/语音文本兜底)"]
    O --> C["统一清洗 & 被动预算重切"]
    C --> API["QQ OpenAPI v2"]
```

## 快速上手

### 1. 安装到 DSH desktop profile

将仓库链接到 `~/.dsh/profiles/desktop/package.json`，并把 `@gsskvn/dsh-qq` 加入 `dsh.profile.bundles`（用于加载左侧栏控制中心 `client.js`）：

```json
{
  "dependencies": {
    "@gsskvn/dsh-qq": "link:/path/to/dsh-qq"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "@gsskvn/dsh-qq"
      ]
    }
  }
}
```

### 2. 配置实例

参考 [`examples/cordis.patch.example.yml`](./examples/cordis.patch.example.yml) 在 `~/.dsh/cordis.patch.yml` 中插入一个或多个实例（本包内置 `cordis.patch.yml` 故意保持 `[]`，不会生成幽灵 `default` 实例）。

### 3. 写入凭据并启动

打开左侧栏 **「QQ 机器人 → 状态与凭据」**，在 **「QQ 机器人账号凭据（AppID / AppSecret）」** 卡片里直接填写并点击 **「保存并连接」**——插件会自动将凭据加密写入 DSH 凭据库、做只读连通校验并热重连上线（配置文件与日志中零明文）。

你也可以直接在 DSH **设置 → 凭据** 页面按实例 ID（`-` 转 `_` 后大写）手动添加：

- `DSH_QQ_<INSTANCE>_APP_ID`
- `DSH_QQ_<INSTANCE>_APP_SECRET`

> 完成后即可在左侧栏「QQ 机器人」管理功能开关、自定义人设、查看健康状态、浏览记忆或试听语音。

## 三种运行模式

| 维度 | `companion`（陪伴） | `mirror`（活会话镜像） | `assistant`（工作助手） |
|---|---|---|---|
| **用途定位** | 聊天陪伴，系统提示更自然人性化 | 把 DSH 桌面端**正在聊的那个窗口**直接接到 QQ 上，方便出门用手机续接电脑端同一场对话 | 偏严肃克制的办公助手，专注任务与安全文件收发 |
| `adoptLiveSession` | `false` | `true`（直接借用活会话，不新建独立会话） | `false`（按需可开） |
| `contextRotateKb` | `350` | 强制 `0`（禁自动轮换与 `/new`） | `350` |
| `processingTimeoutMs` | `120000` | 默认 `0` | `120000`（借用时 `0`） |
| `privacy.enabled` | 默认 `true` | 默认 `false` | 默认 `false` |
| `memory` / `stickers` / `kaomoji` | 默认开 | 默认关（记忆锁定） | 默认关 |
| `progressMarkers` | `false` | `true` | `false` |

> **什么是「活会话镜像」（`mirror`）？**  
> 普通机器人（`companion`）会在后台为 QQ 单独创建独立会话；而「活会话镜像」不另开新对话，而是通过 `adoptLiveSession: true` 直接绑定并复用你在 DSH 桌面端已经打开的活跃会话。你在电脑上聊到一半出门，在 QQ 发消息就能接着同一个上下文继续聊；同时插件会锁死自动轮换和 `/new`，并默认开启进度标记（`……` / `✓ 完成`），避免误删或打断正在进行的工作。

## 斜杠命令

| 命令 | 权限 | 说明 |
|---|---|---|
| `/help` | 所有人 | 显示当前可用命令 |
| `/ping` / `/status` | 所有人 | 存活检查与实例连接状态 |
| `/me` | 所有人 | 查看自身 openid、管理员身份与当前会话信息 |
| `/new` | 管理员 | 重置当前会话（借用网页活会话时受保护禁止） |
| `/隐私 [开\|关]` | 管理员 | 查看或热切换隐私模式（区分私聊与群聊记忆） |
| `/approve` `/always` `/revoke` `/reject` | 管理员 | 远程工具审批控制（`/always` 无 pending 时可预开启） |
| `/语音测试 [文本]` | 管理员 | 合成并发送一条测试语音验证链路 |
| `/重启` | 管理员 | 远程重启 DSH（需 `ops.restart.enabled: true` 且已注册 `restartProvider`） |

## 控制中心与热生效开关

控制中心包含 7 个标签页：**功能开关**（18 项即时持久化至 `<dataCwd>/_功能开关.json` 的控制项，含 **颜文字表达开关** 与 **颜文字/表情包发送概率滑块** + 实时互斥配比预览，无需重启 DSH）、**人设设定**（按实例切换启用状态、选择 **陪伴人设 / 工作助手人设 / 机器人人设** 类型、一键填入官方中性模板或自由编写提示词，即时保存至 `<dataCwd>/_人设设定.json`，默认关闭不改动原有预设）、**状态与凭据**、**记忆浏览**（含「立即留底备份」）、**体检诊断**、**图库与白名单**、**快捷工具**（0 配额 HTML5 `<audio>` 语音试听 + 白名单消息/安全本地文件发送）。

全部 HTTP 接口（前缀 `/plugins/dsh-qq/api`）均强制同源/回环校验与 `Cache-Control: no-store`；所有 `POST` 接口额外强制 `application/json`：

- `GET`: `/status`、`/health`、`/memories`、`/stickers`、`/identities`、`/probe`、`/switches`、`/persona`、`/credentials`
- `POST`: `/switches`、`/persona`、`/credentials`、`/memory-archive`、`/voice-preview`、`/voice-test`、`/push`

## 离线诊断 CLI（`scripts/doctor.mjs`）

DSH 未启动时也可只读运行：

```bash
node scripts/doctor.mjs status --cwd /path/to/workspace
node scripts/doctor.mjs health --cwd /path/to/workspace --privacy
node scripts/doctor.mjs all    --cwd /path/to/workspace --adopt-live
node scripts/doctor.mjs memory --cwd /path/to/workspace --scope shared --privacy --full
```

## 扩展接口（`ctx.qq`）

外部插件只需 `ctx.inject(['qq'], ...)` 即可在不复制核心代码的情况下挂接能力：

```js
export const inject = []

export function apply(ctx) {
  ctx.inject(['qq'], ({ qq }) => {
    const disposers = [
      qq.registerFeature({
        id: 'my-feature',
        filter: { modes: ['companion'] },
        onPromptAssemble(turnCtx, sections) {
          return [...sections, '（系统信息，不用回应：自定义上下文）']
        },
      }),
      qq.registerCommand({
        name: 'hello',
        ownerOnly: true,
        handler: async () => 'Hello from extension!',
      }),
      qq.registerTtsProvider({
        id: 'custom-tts',
        synthesize: async (text) => null,
      }),
      qq.registerRestartProvider({
        id: 'custom-restart',
        restart: async () => ({ ok: false, message: 'not implemented' }),
      }),
    ]
    ctx.effect(() => () => disposers.forEach((d) => d?.()))
  })
}
```

此外可通过 `qq.push(instanceId, chat, { text | imagePath | audioPath | filePath })` 安全地主动推送消息，无需任何脚本解析配置文件。

## 开发与验证

```bash
npm run check:syntax   # node --check 检查 src/, scripts/, test/
npm run check:privacy  # 扫描真实 openid/AppID/密钥/私密路径（支持 .privacy-local.json）
npm test               # 运行 node --test 行为与接线测试（114 项）
npm run check          # 一次性运行以上全部检查
```

## 安全与隐私设计

- **Fail-Closed ACL**：白名单默认空数组，未显式放行的私聊/群聊一律拒绝并记录 `_访问控制.log`。
- **SSRF 防护**：媒体与文件下载仅限 HTTPS 与腾讯系域名后缀，阻断 IP 字面量、本地主机、重定向与嵌入凭据。
- **文件发送边界**：仅允许工作区与 `allowedSendDirs` 内普通文件，拒绝目录穿越、符号链接、硬链接与超 30MB 文件。
- **零私人数据入库**：仓库不含任何真实凭据、openid、AppID 或本机路径，GitHub Actions CI 每次推送自动复查。

## License

[MIT](./LICENSE) © 2026 gsskvn
