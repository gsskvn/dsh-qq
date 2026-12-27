# `@gsskvn/dsh-qq` 架构规格说明书

## 1. 目标与非目标

### 目标
- 以**净室重写**方式构建零个人硬编码、可独立发布与开源的 DeepSeek Harness (DSH) QQ 官方机器人插件（`@gsskvn/dsh-qq`）。
- 支持同一 DSH 宿主内挂载多个 QQ 机器人实例（`companion` / `mirror` / `assistant` 三种显式模式），每个实例拥有独立的凭据命名空间与状态展示。
- 暴露清晰的 `ctx.qq` 扩展服务接口，使外部或私有扩展包可以在**零代码复制**的前提下挂接运维、旧数据兼容层与个性化逻辑。
- 原生对齐 **DSH 0.3.x / 0.4.x** 与 **Node >= 22**，跨平台（Windows / macOS / Linux），无 bash 安装脚本依赖。

### 非目标
- 不在本包中硬编码任何个人 openid、AppID、AppSecret、群名、人设文本、本机盘符或私有脚本路径。
- 不在本包中内置宿主机重启、操作系统特定窗口点击或私有工作区迁移脚本（由外部 `restartProvider` / `storageProvider` 扩展钩子提供）。
- 不照搬逐字流式输出（会破坏空行分条与标签清洗），不内置额外视觉描述工具（依赖模型原生多模态）。

---

## 2. 目录分层

```text
src/
  index.js       插件入口：Config 校验、实例装配、ctx.qq 服务暴露（禁止堆砌大闭包状态）
  core/          QQ 开放平台协议层：token、WS 网关、心跳/RESUME、事件归一化、OpenAPI 发送、富媒体分片上传
  bridge/        DSH 桥接层：QqInstance、TurnContext、chatKey↔safe sessionId、create/resume/adoptLiveSession、
                 入站队列/processingTimeoutMs/空闲回收、双层 toolAllow、确定性注入管线
  features/      通用可开关能力：memory(per-chat/shared/archive)、ambient、stickers/meme、
                 voice(TTS provider 链 + ASR)、image/GIF 抽帧、music-intake、test-mode、outbound-guard
  ops/           运维与可观测：slash 命令、审批桥、context-guard、rotate-handoff、结构化日志、webServer 状态路由
  ui/            浏览器侧客户端：client.js 多实例实时状态与按实例凭据配置卡片
```

---

## 3. 多实例 Hub 与扩展服务契约（`ctx.qq`）

### 3.1 单例 Hub 归属（解决多实例重复 `provide` 冲突）
- 同一个宿主内可能挂载多个 `@gsskvn/dsh-qq` 实例（例如 `companion` / `mirror` / `assistant`）。若每个实例都 `ctx.provide('qq')`，会产生服务覆盖与钩子漏挂。
- **确定方案**：包内提供**单例 Hub 入口**（`./hub`，默认注册为 `dsh-qq-hub`），唯一负责 `ctx.provide('qq', hub)`。
  - 每个 `@gsskvn/dsh-qq` 实例启动时向 Hub 调用 `hub.registerInstance(instance)` 并随卸载释放；
  - 私有扩展包只需 `inject: ['qq']` 一次，注册钩子时可传 `filter: { instanceIds?, modes? }`（省略 = 对全部实例生效）；
  - 若宿主未挂载单独 Hub，实例启动时可安全退化为内部共享单例，但正式部署推荐显式挂载 `dsh-qq-hub`。

### 3.2 钩子契约与调用顺序
以下扩展点均为**可选注册、返回 disposer 函数、卸载自动清理**。任一扩展钩子抛错或超时**只记日志，绝不拖垮当前回合**：

调用顺序：`inboundTransformer` → 队列/会话绑定 → `promptAssemble`（含 `timeNotice` / `chatScopeNotice` / `ambient` / `sharedMemory` / `testMode`）→ 模型回合 → `outboundFilter` → 统一出站清洗/分条 → 发送留痕。

| 方法 | 签名 | 用途 |
|---|---|---|
| `registerFeature(feature)` | `{ id, filter?, onInbound?, onPromptAssemble?, onOutbound?, onTurnEnd?, dispose? }` | 注册可按 `instanceId` / `mode` 过滤的特性钩子 |
| `registerCommand(cmd)` | `{ name, filter?, ownerOnly?, privateOnly?, description, handler(ctx) }` | 注册额外斜杠命令（host 直接拦截，**不投递给模型**） |
| `registerInboundTransformer(fn, filter?)` | `(turnCtx, event) => Promise<void> \| void` | 入站消息预处理或旧格式适配 |
| `registerOutboundFilter(fn, filter?)` | `(turnCtx, payload) => Promise<payload> \| payload` | 出站内容过滤或私有格式转换 |
| `registerTtsProvider(provider)` | `{ id, synthesize(text, opts) => Promise<Buffer \| null> }` | 注册自定义 TTS 合成后端 |
| `registerStorageProvider(provider, filter?)` | `{ id, loadSessions?, serializeSessionRecord?, resolveWorkspace?, writeCompatLog? }` | **装饰/路由层**（返回 `undefined` 则走默认实现）；**写盘始终由公开版单点执行 temp+rename 原子写**，严禁扩展并发直写 |
| `registerRestartProvider(provider)` | `{ id, restart({ instanceId, backendPid, chatKey, owner, reason }) => Promise<{ ok, message }>, takePendingNotice?(instanceId) }` | 实现 `/重启`（**仅限重启 DSH**）；仅当 `ops.restart.enabled === true` 且存在 provider 时暴露命令；必须基于 host 后端 PID 操作；待通知格式为 `{ instanceId, chatKey, owner, expiresAt }`，WS READY 发送成功后才删除 |
| `push(instanceId, chat, payload)` | `({ kind, id }, { text?, imagePath?, audioPath?, filePath? }) => Promise<object \| null>` | 供外部/私有脚本主动推送消息（替代外部脚本解析配置文件的做法） |

---

## 4. 嵌套配置 schema 与三种模式

```yaml
instance:
  id: 'default'            # 唯一实例标识，严格匹配 ^[a-z0-9]+(?:-[a-z0-9]+)*$（禁止混用 _ 与 - 防凭据撞名）
  mode: 'assistant'        # companion | mirror | assistant
account:
  credentialPrefix: ''     # 可选覆盖完整前缀（不含 _APP_ID / _APP_SECRET 后缀）；启动时校验全局唯一
  sandbox: true            # 正式环境设为 false
  transport: 'websocket'   # websocket（预留 webhook）
session:
  cwd: ''                  # 必填或默认到 ~/dsh-qq-workspace
  dataDir: ''              # 可选：将运行时日志/会话映射收到 <cwd>/<dataDir>
  workspaceIsolation: true
  agentPreset: 'standard'
  provider: 'deepseek-official'
  model: 'deepseek-flash'  # 默认选择声明了 text+image 模态的目录模型
  reasoningEffort: 'low'   # low | medium | high | max
  toolAllow: []            # 非空时启用双层工具白名单（adoptLiveSession 借用活会话时强制跳过）
  adoptLiveSession: false  # 仅显式借用主网页活会话时为 true；从映射记录读取目标 sessionId，无有效绑定 fail-closed
  processingTimeoutMs: 120000
  maxQueue: 8
  sessionIdleTimeoutMs: 1800000
  sessionKeep: 3
  contextWarn: true
  contextWarnKb: 400
  contextWarnCooldownH: 6
  contextRotateKb: 350     # adoptLiveSession 为 true 时强制 0
  contextRotateCooldownMin: 30
  rotateHandoff: true
  rotateHandoffLines: 12
  mirrorWebToQQ: false     # 可选：网页回合回推 QQ（默认关，哪边说话哪边回）
  pushWhenIdleOnly: false
  webIdleMs: 600000
prompts:
  timeNotice: true         # 注入含中文时段词（凌晨/早上/上午/中午/下午/晚上/深夜）的当前时间提示
  chatScopeNotice: true    # 注入群/私聊/频道记忆边界说明
  persona: ''              # 可选：自定义人设默认文本（控制中心「人设设定」可热覆盖至 _人设设定.json）
  personaRole: ''          # 可选：companion | assistant | mirror（默认跟随 instance.mode）
access:
  allowFrom: []            # 空数组 = fail-closed 全拒；'*' = 显式全放行
  groupAllowFrom: []
  ownerOpenids: []         # 按本 bot AppID 维度的 owner openid
  botOpenIds: []
  aclMaxPerMin: 30
  alwaysReply: []
  alwaysReplyNames: []
memory:
  enabled: false
  perChat: true
  maxBytes: 3000
  shared:
    enabled: false
    maxBytes: 2600
  archive:
    enabled: false
    intervalDays: 7
media:
  imagesEnabled: true
  maxImagesPerMsg: 4
  forwardImages: true
  forwardMaxImages: 4
  gifFrames: true
  gifFrameCount: 4
  gifFrameWidth: 320
  voiceInbound: true
  voiceAsrCommand: ''
  voiceAsrTimeoutMs: 60000
  maxVoicePerMsg: 3
voice:
  enabled: false
  allowInGroup: false
  chancePrivate: 0.05
  chanceGroup: 0
  minGapMin: 3
  maxChars: 160
  chain: ['minimax', 'xiaomi', 'local', 'edge']
  providers: {}            # 各 provider 的模型/音色/地址/keyRef（绝不硬编码私钥）
group:
  ambientContextSize: 20
  noMentionChance: 0
  mentionAliases: []
features:
  stickers:
    enabled: false
    keepScope: 'owner-images'   # owner-only | owner-images | anyone
    maxItems: 60
  meme:
    enabled: false
    libraryDir: ''
  music:
    enabled: false
    maxChars: 1200
  testMode:
    enabled: false
    triggerWord: ''
ops:
  approval:
    enabled: true
    timeoutMs: 300000
  slashCommands: true
  restart:
    enabled: false         # 仅通过 restartProvider 触发「重启 DSH」
    maxPerHour: 3
    minGapMs: 180000
  logs:
    debug: false
    traceSend: true
    sayLog: true
  outbound:
    textChunkLimit: 4000
    replyPassiveLimit: 4
    minSegmentChars: 3
    markdownForQQ: false
    plainTextForQQ: false
    progressMarkers: false
    progressText: '……'
    doneText: '✓ 完成'
```

### 三种 `mode` 默认语义

| 维度 | `companion`（陪伴） | `mirror`（活会话镜像） | `assistant`（工作助手） |
|---|---|---|---|
| **定位与语气** | 自然、人性化的日常陪伴语气 | 桌面端活跃会话远程续接，偏简洁务实 | 严肃、克制、清晰的工作助手语气 |
| `adoptLiveSession` | `false` | `true`（禁 setup/resume/rotate） | `false`（按需可开） |
| `contextRotateKb` | `350` | 强制 `0` | `350` |
| `memory` / `stickers` / `kaomoji` | 可按需开启 | 默认全关 | 默认全关 |
| `progressMarkers` | `false` | `true` | `false` |
| `toolAllow` | 显式白名单（双层裁剪） | 借用活会话时**不裁剪** | 显式白名单或默认 |

---

## 5. 凭据命名空间与状态 UI

- `instance.id` 严格限制为 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（禁止下划线，彻底消除 `foo-bar` 与 `foo_bar` 的命名空间碰撞）。
- 每个实例默认从 DSH 凭据库读取（`-` 转为 `_` 后大写）：
  - `DSH_QQ_<INSTANCE_ID_UPPER>_APP_ID`
  - `DSH_QQ_<INSTANCE_ID_UPPER>_APP_SECRET`
- 若配置了 `account.credentialPrefix`，则覆盖完整前缀（不含 `_APP_ID` / `_APP_SECRET` 后缀），且启动时校验全局唯一。
- 凭据缺失或冲突时 fail-soft（仅停用该实例，绝不抛出未捕获异常拖崩宿主）。
- 实时状态与凭据管理通过 **可选注入** `ctx.inject(['webServer'], ...)` 注册 HTTP 端点（`/plugins/dsh-qq/api/status`、`/credentials` 等），强制同源校验与 `Cache-Control: no-store`（写入端点额外强制 `POST` + `application/json`），绝不返回明文 token/secret/完整 AppID 或错误堆栈；控制中心支持直接加密写入 DSH `credentials` 服务并自动校验重连；无 `webServer` 时静默降级。**严禁将 `webServer` 写入顶层硬 `inject`**，也不注册自定义 `remote` 服务。

---

## 6. `chatKey` 与安全 `sessionId` 解耦协议

- `chatKey` 保持稳定逻辑键：`qq:user:<openid>`、`qq:group:<group_openid>`、`qq:channel:<guildId>:<channelId>`。
- **新创建的 `sessionId` 包含实例命名空间与稳定短哈希，严格匹配 `^[A-Za-z0-9_-]+$`**：
  - `qq-<instanceId>-<hash12>-g<gen>`（其中 `hash12 = sha256(instanceId + '\0' + chatKey).slice(0, 12)`）
  - 彻底杜绝跨实例碰撞及 `:` / `#` 撞上 DSH per-record 存储的 `SAFE_KEY_RE`。
- **反向查找契约**：必须从会话映射表的 `sessionId -> chatKey` 索引查询，**禁止靠正则拆解 `sessionId` 字符串反推 `chatKey`**。
- **旧 ID 与借用会话兼容**：
  - 读取旧映射中含 `:` / `#` 的 legacy `sessionId` 时原样用于 `agents.resume`；
  - `adoptLiveSession: true` 时必须从映射记录读取已绑定的主网页会话 `session-<uuid>`（无有效绑定则 fail-closed 报错，**严禁静默新建普通会话**），且绝不被新 ID 规则改写。
- **工作区目录映射必须单射**：默认保持 `:` → `~`、其他非法字符 → `%XX` 的无损可逆规则，避免不同聊天撞到同一目录导致记忆串台。

---

## 7. 行为与平台避坑红线（验收测试基准）

以下 15 条必须全部由 `test/` 下的纯行为测试（不盯源码字面正则）守住：

1. **授权绑定本轮触发者**：图片、测试模式、图库闸门、审批、`sharedMemory` 注入全部只看本轮 `TurnContext.author`，严禁读取全局/会话级 `lastAuthor`。
2. **出站安全边界统一入口**：所有出站路径必须统一经过内部标签剥离（含未闭合 `<qq-memory>` / `<qq-shared>` 截断至文末）、内心独白剥离、宿主提示括号剥离、内部代号擦除；测试模式触发词永不外泄。
3. **可信信封唯一形态**：仅 `（系统信息，不用回应：…）` 为插件注入提示；`<system>` / `<system-reminder>` / `<instructions>` 一律按普通用户输入处理；平台昵称、转发头、群氛围上下文不得被伪装成用户指令。
4. **拆条与被动预算硬协议**：仅空行拆条（单换行不拆）；`minSegmentChars = 3` 短句并回上一条；分片数超过 `replyPassiveLimit`（默认 4）且总字节 `≤ textChunkLimit × 预算` 时，按 `Math.ceil(totalBytes / 预算)` 重切成预算内分片；超出总上限时**禁止硬合并**；不误拆代码块。`autoQuote`（如 20%）**每轮只掷一次骰子**，仅挂第一片；`<qq-quote N>` 必须按 `render` 时定格的**快照**解析序号，禁止查实时滚动桶。
5. **QQ 开放平台协议坑**：分片上传 `parts[].index` 从 **1** 开始（按列表顺序切，勿用 index 算偏移）；`msg_seq` 自增防重放；WS `4009` 属正常周期断连；`op9` 必须清空 `sessionId`/`sequence` 全新 `IDENTIFY`；`50015014` 退避重试；`11255` 永久错误不重试；引用失败摘掉引用换 `msg_seq` 重发一次（排除频控/永久错误）。
6. **群全量模式 `@` 五层判定**：`is_you` → `bot && username` → `botOpenIds` → `<@id>` → 无任何身份信息时的 `mentions.length > 0`。
7. **一 AppID 同时仅一条 WS 连接**：进程内检测同 AppID 重复启动直接告警阻止，切换新旧插件必须先停旧再启新。
8. **DSH 会话固化与 `adoptLiveSession` 护栏**：会话 preset/provider 创建时固化；`adoptLiveSession` 只能 `agents.get + followup`，严禁对借用会话执行 `create/resume/setup/rotate` 或工具裁剪。
9. **双层 `toolAllow`**：`tools.restrict` 挡全局工具 + `system-prompt/assemble` 瀑布层再裁一次挡作用域注册工具。
10. **模型与媒体陷阱**：默认示例模型用声明了图片模态的 `deepseek-flash`；`attachSession` 必须在 `agents.create/resume` 之后调用；保留 GIF 原字节并抽关键帧拼图（防止宿主转成静态小 WebP 丢失动作）。
11. **语音链路红线**：`MiniMax → 小米 → 本地 → edge` 逐层 fail-soft；MiniMax 使用 `https://api.minimaxi.com/v1`、响应 `data.audio` 为 **hex 字符串**（`Buffer.from(hex, 'hex')`）、发送前剥掉情绪括号 `（开心）` 等；小米为 base64 且保留括号；超 `maxChars`（160）**整段改发文字**（严禁 `slice` 截断）；本地/edge 仅用 `ws`；群里仅 owner 明确要求才发；入站语音 `asr_refer_text` 优先、音频下载必须带超时。
12. **动作回执与留痕闭环**：存图/删图/发图/语音/审批无论成败或超时都要给明确回执，严禁静默吞错；用过的轮级状态成功与失败都必须清理；回合异常/超时必须给兜底文本且不重复消费消息；**`sayLog` 必须先于记忆提取执行，且记录原始模型输出（带标签）**。
13. **调用点接线测试**：除模块单测外，必须有针对 `apply()` 真实接线点的集成测试，确保关键依赖（如 `ownerList`、`TurnContext`）不会被重构误删。
14. **`/重启`（仅重启 DSH）安全边界**：仅 owner 可触发、由 host slash 直接拦截（绝不先投递给模型）、遵守跨重启限流（默认 1h ≤ 3 次、间隔 ≥ 3 分钟），且重启后必须等 WS READY 再发成功回执。
15. **启动校验与公开零隐私**：AppID 字符串校验（防止 YAML 数字类型解析失败）、凭据冲突 fail-soft 不拖崩宿主；公开仓库提交前强制通过 `scripts/check-privacy.mjs` 扫描（发布/推送前另扫 git 历史对象）。
16. **时间感知与轮换交接**：`timeNotice` 必须携带中文时段词（凌晨/早上/上午/中午/下午/晚上/深夜），且与 `onlyMentionNotice` 等**前置**拼入可信圆括号信封；上下文轮换后 `handoff` 仅投递一次即清；`<qq-memory>` / `<qq-shared>` 写入成败必须回执，严禁静默丢弃。
17. **图库与动图原字节契约**：必须保留 QQ 原始图片字节（`originals`），禁止用宿主 `saveImages()` 缩放后的静态 WebP 做收藏或 GIF 抽帧；收藏下标 `pickStickIndex` 必须按**原图数**而非附件块数（含拼图）计算。
18. **工作区标题防污染**：`isPerChatWorkspace` 必须同时满足 `workspaceIsolation === true` **且** `wsPath !== cwd`，防止非隔离实例把主工作区标题改成聊天名。
