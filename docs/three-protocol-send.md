# 三协议发送设计稿（chat / responses / anthropic）——最终选型 v1.1

**状态：最终选型，未实现。** 本稿为设计稿；实现前需完成阶段 0 的 `AGENTS.md` 硬边界修订与插件内部契约 docs PR。未定字段、端口与错误码以「待拍板」标注，见 §9。

## 0. 最终决定（先看这里）

**选定方案 D1：`chat` 继续由 SillyTavern Custom 源直连网关；`responses` / `anthropic` 由插件服务端的固定回环端口中继转发并翻译。**

- `chat`：沿用 v3 已验证路径——`custom_url = https://api.apercus.ai/v1`，`api_key_custom` 的 active 条目放当前绑定网关 key，ST 服务端直连网关。
- `responses` / `anthropic`：`custom_url = http://127.0.0.1:<固定端口>/<face>/v1`，`api_key_custom` 的 active 条目放插件服务端发行的 per-process relay credential（不是网关 key）；中继解析到当前用户绑定后，用绑定信封里的网关 key 请求固定网关路径。
- 非 chat 面首期（P0）只允许从**空 Custom 配置**或**插件自有 Custom 配置**进入；第三方 URL / 非插件 `api_key_custom` 条目在确认后也不覆盖，提示用户先自行清空。这样非 chat 状态下 ST `api_key_custom` 不保留任何插件网关 key 或用户自有 key 的 inactive 条目，避免 ST 1.19 `secret_id` 选中历史条目。
- 不选 D2（三面全部走中继）：D1 保留 v3 现有 chat 连接、key 刷新、Custom 源清理与 UI 回滚逻辑，chat 不依赖中继存活/端口绑定；代价是 chat 继续保留 v3 已有的 ST Custom 源残余（见 §6.3），该残余已在项目部署边界内登记。
- 不修改 SillyTavern 源码、不新增后端 source、不手填/共享 key、不引入网关侧替代凭据；relay credential 仅用于 ST 服务端到本插件回环中继的本地认证，不能访问网关数据面。
- 关键实现决定：固定回环端口（不放退路，端口号待拍板）、非 chat 用不透明 relay credential、模型列表复用网关插件查询面 `/api/plugin/me/models`、`/status.protocols` 保持现状不冒充已连接、P0 只做纯文本 + 流式/非流式。
- **网关依赖**：`POST /v1/responses` 目前按网关契约记录为 501 占位未挂载（以 Gateway 仓库最新 `docs/api/api.md` / `openapi.yaml` 为准）；首个可交付面优先 `anthropic`，`responses` 适配器可先实现/单测，但真实 ST 门控必须在网关挂载且有目标模型后进行，未挂载前 UI 不启用该面。

## 1. 核对基准与仓库现状

### 1.1 实现基线

当前 `main` 为 `3518a12`（`upstream/main`，含 v3 连接/查询实现、model-health 与退出登录并发修复），不再是最初的未接通骨架；旧 `84b41e2` 中的 `gw.apercus.ai` / `/api/user/balance` 常量已被替换。**本稿以 `main`（`3518a12`）为后续实现基线**，实际连接代码在：

- `server/gateway-client.js`：连接域与查询面客户端；`PORTAL_ORIGIN = https://gateway.apercus.ai`，使用固定 `/api/connect/requests`、`/api/connect/requests/poll`、`/api/plugin/me`、`/api/plugin/me/keys`、`/api/plugin/me/key`、`/api/plugin/me/models`、`/api/plugin/me/model-health`、`/api/plugin/me/balance`、`/api/plugin/me/account-summary`、`/api/plugin/logout`。
- `server/core.js`：`DATA_ORIGIN = https://api.apercus.ai`、`GATEWAY_CUSTOM_BASE_URL = https://api.apercus.ai/v1`；`/apply-model`、`/plan`、`/status`、`/connect`、`/logout` 等路由。
- `server/secrets-binding.js`、`server/binding-store.js`：`apercus_gateway` 信封、`api_key_custom` 写入、`custom_keys` 归属、key 刷新与清理。
- `ui/index.js`、`ui/logic.mjs`：模型选择、`custom_url`/`custom_model` 写入与回滚、预设切换清理、状态展示。

补充核对（`3518a12`）：`docs/api/api.md` v0.4 仍把 `GET /model-health` 标为“契约先行、尚未实现”，但代码已经挂载该路由并接入查询客户端与 UI；本设计只把 `/model-health` 当作既有查询面，不依赖该文档状态，实施内部契约 PR 时顺手对齐这处上游文档偏差。

设计稿若与 v3 实际代码不一致，以“网关契约 + v3 现有连接实现”为准；插件内部契约变更先走 docs PR 登记。

### 1.2 网关契约（Gateway `docs/api/api.md`）

- 数据面唯一命名空间 `/v1`：`POST /v1/chat/completions`（chat）、`POST /v1/responses`（responses）、`POST /v1/messages`（anthropic messages）；鉴权一律 `Authorization: Bearer <用户 key>`，`x-api-key` 不是数据面鉴权方式；路径绑定协议面，无协议翻译。
- **responses 面状态**：网关契约记录 `POST /v1/responses` 为 501 占位未挂载（契约先行）；实现与启用前必须向 Gateway 仓库最新 `main` 核对实际挂载与目标模型，未挂载不得把 responses 标为可用。
- 连接/查询面：`https://gateway.apercus.ai` 的 `/api/connect/*`（匿名发起/轮询）与 `/api/plugin/*`（登录凭据 Bearer）；`GET /api/plugin/me/models` 返回与 `/v1/models` 同一可见集的独立投影，条目额外带 `protocol_faces`。
- 数据面 `GET /catalog/models` 存在但当前 v3 插件不使用；本设计复用插件现有 `/api/plugin/me/models` 查询面，不新增数据面目录路径。
- responses 面特殊约束：`previous_response_id` / `conversation` / `background` 一律 400 `invalid_request_body`；流式单事件 4MiB 上限；流式错误帧有 responses 方言第三臂；非流式 2xx 内嵌 `response.failed` 等失败事件时网关原样透传（已知残余）。
- 错误归一化：网关对多数上游错误返回固定文案；但未识别 SSE、非 SSE Content-Type、压缩降级、非流式 responses 失败体等有直通残余，客户端必须校验响应形态。
- `apercus_antitrunc` / `apercus_antitrunc_sections` 仅在 chat 面生效。
- 网关侧是否重试/换道以 Gateway 仓库现行契约为准（本稿不依赖“网关必然换道重试”作为中继不重试的前提；中继自身始终不重试）。

### 1.3 SillyTavern 源码核对（1.19.1；1.17.0 结论复用）

- Custom 源 `POST ${custom_url}/chat/completions`，请求头 `Authorization: Bearer <readSecret(SECRET_KEYS.CUSTOM, request.body.secret_id)>`；`/generate` 可按请求体 `secret_id` 选择任意 `api_key_custom` 条目（含 inactive 历史条目），缺省才读 active。模型列表/状态检查发 `GET ${custom_url}/models`；服务端合并 `custom_include_body` / `custom_include_headers` 并应用 `custom_exclude_body`。
- ST `SecretManager.writeSecret` 追加新条目并停用全部旧条目；`deleteSecret` 删除指定条目后，若无 active 条目会重新激活数组第 0 项。只读回 active 值不能证明 `secret_id` 实际选中了哪一条。
- `/generate` 使用浏览器提交的 `request.body.custom_url`，不是服务端 settings.json 的值；ST 对该任意 URL 仍附上选中的 `api_key_custom`。`/apply-model` 校验 settings 只防误配，不是运行时安全边界。
- ST 1.19.1 Custom 前端 `generate_data` 带有 `messages`、`model`、`temperature`、`frequency_penalty`、`presence_penalty`、`top_p`、`max_tokens`、`stream`、`logit_bias`、`stop`、`n`（仅多 swipe）、`reasoning_effort`、`verbosity`、`custom_prompt_post_processing` 与四个 `custom_*`；Custom 分支不设置 `top_k`、`seed`、`max_completion_tokens`。服务端为 Custom 源构造 `requestBody` 时只取显式字段（`messages/model/temperature/max_tokens/max_completion_tokens/stream/presence_penalty/frequency_penalty/top_p/top_k/stop/logit_bias/seed/n` 与 `bodyParams` 的 `logprobs`/`top_logprobs`/注入字段），`reasoning_effort`/`verbosity`/`custom_prompt_post_processing` 不进入该 `requestBody`（后处理已作用于 `messages`）；`top_k`/`seed`/`max_completion_tokens` 为 undefined 被 JSON 序列化省略；工具字段在工具调用开启时注入；`custom_include_body` 可追加任意键。
- 作者注默认角色是 `SYSTEM`，世界书 depth 注入默认也是 `SYSTEM`；Custom 源默认原样透传，因此默认配置下 `messages` 可能出现非开头的 `system` 消息。`custom_prompt_post_processing` 非 `NONE` 时 ST 服务端会重排/改写 messages。
- Claude 源发送 `${reverse_proxy || api.anthropic.com}/messages`，鉴权头是 `x-api-key`（`proxy_password` 或 Claude secret），不带 `Authorization`；`proxy_password` 在浏览器可见设置中。与网关 Bearer 不兼容，不采用。
- ST 1.19.1 没有 Responses 完成源。
- 插件路由挂载在 `/api/plugins/<id>`，位于 CSRF 与登录中间件之后；ST 服务端向 Custom 上游发出的请求没有会话 Cookie/CSRF，不能直接使用插件路由作为 `custom_url`。
- ST 1.19.1 的 `tryParseStreamingError()` 内部 `throw` 被自身 `catch` 吞掉；`forwardFetchResponse()` 对上游流没有源流错误处理。200 提交后的流内错误/断流不能保证被 ST 判为失败；流式路径还可能把上游 401 改写成 400。
- `saveSettingsDebounced` 无完成 Promise；v3 UI 使用 `saveSettings()` + `SETTINGS_UPDATED` 事件确认的 `persistSettings()`，不确定时回滚/不写凭据。
- ST `requestProxy.enabled` 会替换全局 HTTP(S) Agent，可能把发往 loopback 的请求（含 Authorization）送到代理；`privateAddressWhitelist.enabled` 可被用户配置排除 loopback。
- 多用户隔离仅在 ST `enableUserAccounts: true` 下成立；反向代理认证只产生单一 principal，不能替代 ST 用户边界。

### 1.4 v3 现有连接实现给我们的约束

- 连接只经网关网页授权契约交付 `login_credential` + `key` + `username`，写入 `apercus_gateway` 信封；插件不创建/删除/重置 key，不提供手填 key 入口。
- 查询面（`/models` 等）使用 `login_credential` 访问 `gateway.apercus.ai`；`/plan` 使用 `key` 访问 `api.apercus.ai/v1/chat/completions`，遇 401 可凭登录凭据刷新 key。
- 现有模型接入只允许 `custom_url = https://api.apercus.ai/v1`，`/apply-model` 把当前 key 写入 `api_key_custom` 并记入信封 `custom_keys`；UI 在 `custom_url` 不等于网关 base 时触发清理，预设切换也有清理路径。
- 因此新增非 chat 面必须接入同一套信封/归属/清理体系，不能另起一套独立 secret 或绕过现有授权流程；进入非 chat 时须把插件自有网关 key 条目从 ST `api_key_custom` 清掉（信封仍保留网关 key，供切回 chat 重写）。

## 2. 方案对比与最终选择

| 方案 | 做法 | 结论 |
|---|---|---|
| A. 切 ST 原生 source | chat 用 Custom；anthropic 用 Claude 源 + `reverse_proxy`；responses 等 ST 支持 | 拒绝：Claude 源 `x-api-key` 与网关 Bearer 不兼容；`proxy_password` 会把 key 带入浏览器可见设置；ST 无 Responses 源 |
| A2. ST 原生 Claude 源 + 薄中继换鉴权头 | ST 用 Claude 源指向本地薄中继，由中继替换 `x-api-key` 为网关 Bearer | 拒绝：设 `reverse_proxy` 后 ST 从请求体 `proxy_password` 取 key，relay credential 会进入浏览器可见设置并随请求体回传，违反“凭据不进浏览器/不写其他 secret”的硬边界；虽可复用 ST 原生工具/图片/thinking，仍不采用 |
| B. 插件路由直接当上游 | `custom_url` 指向 `/api/plugins/apercus-gateway/...` | 拒绝：插件路由在 CSRF + 登录中间件之后，ST 服务端请求没有会话/CSRF；关闭 CSRF 不可接受 |
| C. 前端 monkeypatch / 自造 source | 扩展改写 ST 前端请求逻辑 | 拒绝：依赖未文档化 ST 内部实现，跨版本脆弱，易绕过 ST 生成/停止/流式逻辑 |
| **D1. chat 直连 + 非 chat 固定回环中继（选定）** | chat 保持 v3 Custom 直连；非 chat 由插件服务端固定 `127.0.0.1` 端口中继，ST Custom 源指向它；非 chat 用 relay credential 解析绑定并调用固定网关路径 | **采用**：最大化复用 v3 已验证 chat 路径；chat 不依赖中继；非 chat 不把网关 key 留在 ST Custom secret/loopback；代价是新增回环 HTTP 面、relay credential 生命周期与两份协议适配器 |
| D2. 三面全部走中继 | 连 chat 也经固定回环中继（chat 直通转发） | 不选：能消除 chat 面 `api_key_custom` 持网关 key 的同源脚本外泄面，但会让所有 chat 依赖中继存活、需要重写 v3 chat 的 key 同步/清理/回滚路径并回归全部现有测试；在当前“可信本机/认证反代”部署边界下 D1 收益/风险更优。若未来将同源脚本/XSS 纳入威胁模型，可再评估 D2 |

D1 的边界说明：chat 面的网关 key 仍在 ST 服务端 `api_key_custom` 的 active 条目中，ST `/generate` 信任请求体 `custom_url` 的固有暴露仍存在；非 chat 面则不会把网关 key 留在 ST Custom secret 条目或回环请求中（进入非 chat 时删除插件自有网关 key 条目，信封仍保留供切回 chat）。所有残余见 §6.3。

## 3. 总体架构（D1）

```text
SillyTavern 前端 (Custom 源，模型名 = 网关调用名)
        │  POST /api/backends/chat-completions/generate
        ▼
ST 服务端 chat-completions.js (source=custom)
        │  custom_url =
        │    chat:       https://api.apercus.ai/v1
        │    responses:  http://127.0.0.1:17861/responses/v1
        │    anthropic:  http://127.0.0.1:17861/anthropic/v1
        │  Authorization: Bearer <SECRET_KEYS.CUSTOM 选中的条目>
        │    chat:       网关 key（v3 既有行为）
        │    非 chat:    relay credential（不是网关 key）
        ▼
插件服务端
  ├─ chat：ST 直连网关 /v1/chat/completions（不经过中继）
  └─ 非 chat：固定回环中继 http://127.0.0.1:17861/<face>/v1/...
        │  校验 Host/来源/方法/路径/体 + relay credential → 当前用户绑定
        │  从绑定信封读取网关 key / 登录凭据（不落盘、不打印）
        │  adapter: OpenAI chat ⇄ responses / anthropic
        ▼
https://api.apercus.ai（编译期常量）
  ├─ POST /v1/responses（需网关已挂载）
  ├─ POST /v1/messages
  └─ (chat 面由 ST 直连 /v1/chat/completions)
模型列表 GET /<face>/v1/models → 中继用绑定 login_credential 调
  https://gateway.apercus.ai/api/plugin/me/models 后按 face 过滤
        │ 上游流式/非流式响应
        ▼
adapter 翻译回 OpenAI chat JSON / SSE → ST 服务端 → ST 前端
```

固定目标（服务端全部为编译期常量，不接受请求方覆盖）：

- `https://gateway.apercus.ai`：`/api/connect/requests`、`/api/connect/requests/poll`、`/api/plugin/me*`、`/api/plugin/logout`（连接/查询面，v3 已有）。
- `https://api.apercus.ai`：`/v1/chat/completions`（ST 直连 + `/plan`）、`/v1/responses`、`/v1/messages`（中继）。
- 中继不需要也不使用数据面 `/catalog/models`；模型列表复用插件查询面。

## 4. 详细设计

### 4.1 模型到协议面选择

1. 候选面 = 网关模型查询面返回的 `protocol_faces` ∩ `{chat, responses, anthropic}`。
2. 只有账户 `state === authorized`、模型声明该面、该面适配器已落地且（非 chat）中继可用、且该 face 在服务端已验证集合内时才可选；未落地面（例如网关未挂载的 responses）继续禁用。
3. 多面模型优先级：`chat > responses > anthropic`（chat 零翻译且不依赖中继；responses 与 chat 同属 OpenAI 语义，排在 anthropic 前）。网关未挂载 responses 时即使目录声明 responses 也不可选。
4. 不自动回退：选中 `responses` 就只发 `/v1/responses`；网关返回 `model_not_found` / `no_channel` / 400 时如实展示，不尝试其他面。
5. 后续若加手动选面，只改变写入 ST 的 `custom_url`（face 路径）与 `custom_model`，不改变 ST source。
6. 不把目录展示或 `GET /status` 200 当作可连接；`/status.protocols` 保持现有全 `false` 语义（见 §4.9）。

### 4.2 中继生命周期、固定端口与资源控制

- `init(router)` 创建 `node:http` server，只绑定 `127.0.0.1` 的**单个编译期常量端口**（草案 `17861`，待拍板；实现时登记）。不使用 OS 临时端口：临时端口随 ST/插件重启变化，旧设置、旧标签页、恢复预设会指向旧端口；旧端口被本机其他进程抢占后会收到带凭据请求。
- **固定端口不放退路**：`listen` 遇 `EADDRINUSE` 或任何失败，不得换端口重试；记录 `relay unavailable`，不激活 relay credential 接受路径，UI 禁用非 chat 面，`/apply-model` prepare 与 `/relay-sync` 对非 chat 拒绝。同机多个 ST 实例只有一个能启用非 chat 面；chat 直连不受影响。
- **启动清理与轮换（插件 `init(router)` 在 ST 开始监听前由插件加载器调用）**：通过 ST users 模块 `getUserDirectoriesList()` 枚举用户目录定位用户（不自行猜路径；启动阶段没有 `req.user`，必须逐用户按精确归属处理，不能按请求身份回落）。读取绑定信封里的 `relay_ownership`（目标 URL/face、active/pending/history 指纹）。bind 失败时：
  - 仅处理 settings `custom_url` 字节等于插件写入的 relay 目标（active 或 pending target）的配置；
  - 先清插件自有 `custom_url`（或置明确不可用值）；
  - 再按 §4.3 归属删除插件自有 `api_key_custom` 条目（chat 网关 key 按值匹配 `custom_keys`/信封 key；relay 条目按 SHA-256 指纹匹配条目值），按条目 id 删除并重新枚举确认 active 不含插件值且无 inactive 插件条目；用户自有/非插件条目绝不删除；
  - 清理成功后清除 `relay_ownership` 对应归属（保留绑定信封其余字段）；若清理失败/无法确认，保持 URL 已清除并 fail-closed。
  - 若 URL 不匹配记录目标，或凭据既非插件值也不匹配任何记录指纹，视为用户配置，不碰。
- **bind 成功时由服务端完成轮换/修复**：对 `relay_ownership.active` 且 settings `custom_url` 精确匹配、active `api_key_custom` 的 SHA-256 等于 active 指纹（本进程外旧 relay 凭据）的用户，`init()` 按 §4.3 写入协议直接完成本进程 credential 轮换，不依赖 UI 扩展加载；对 pending 且 URL 已等于目标、凭据为空/插件自有的用户，按同一协议补全或回滚；对 pending 但 URL 不等于目标且无 `new_fingerprint`（仅 prepare 后未持久化）的用户清除 pending、不动设置/secret；若有 `new_fingerprint` 但 URL 不匹配，只清理插件自有条目（不碰 URL/用户条目）并 fail-closed。启动轮换失败则 fail-closed（撤销映射、清插件 relay URL/禁用该用户非 chat），不得让旧凭据继续可用。UI 加载后的 `/relay-sync` 此时幂等确认。
- **启动失败不能影响插件初始化与 chat 直连**：所有 relay 启动/清理/轮换异常都要捕获，路由照常挂载；不得抛出到 `init(router)` 导致整个插件（含 chat/查询面）不挂载。bind 失败且清理成功时，旧标签页最多把请求正文和已失效旧 relay 凭据发到被占端口（P0 非 chat 不保留用户 key/网关 key 条目）；清理失败残余见 §6.3。
- **离开中继目标即撤销 token**：切回 chat、`custom_url` 被改为网关 base 或第三方 URL、logout/失效清理、`/release-custom-key` 等任何离开 relay 目标的路径，都必须立即撤销该用户内存映射中的 relay token；不能只在 `/relay-sync` 替换时撤销。
- `exit()`：先 abort 所有在途上游请求，再关闭 server；优雅关闭有截止时间（例如 1 秒），超时 `closeAllConnections`，不阻塞 ST 退出。
- 资源上限：请求体 32 MiB（与网关一致）；非流式响应 4 MiB（与网关文本响应上限对齐，超限固定失败）；SSE 单事件 4 MiB（与网关对齐）；`GET /models` 响应 512 KiB；中继并发硬上限（常量如 16），超限固定 503，不无限排队。流式转发使用 Node 原生 `node:stream`（`Readable.fromWeb` + 自定义 SSE `Transform` + `stream/promises.pipeline`）获得背压与错误传播，取消/超时用 `AbortController` 合并信号（不手写 drain，不整段缓存）；只有 SSE 事件大小门控、首事件提交前门控与固定错误帧转换需要自定义。
- 上游等待不设短于网关契约的超时；网关超时（非流式 300s、流式空闲 300s / 总时长 1800s）和客户端断开 abort 共同收口；中继只加防悬挂兜底，不提前截断合法长流。
- 端口与可用面通过现有受 ST 登录态保护的 `GET /status` 的 `relay` 字段暴露给 UI（草案 `{ base_url, faces }`，字段形状待拍板）；`faces` 是服务端按已落地/已验证适配器与中继状态求出的交集；不新增 `/relay-info` 路由，不得返回 key、relay credential 或指纹。

### 4.3 relay credential 与归属

**非 chat 面不能把网关 key 放进 ST `api_key_custom` 发往回环。** ST 的 generate/status 请求会附上 `api_key_custom`，而 `custom_url` 与 `secret_id` 都可来自持久化设置或请求体；旧标签页/预设/被复用端口可能把选中条目发出去。因此：

- **前置状态（P0）**：非 chat 只允许从**空 Custom 配置**或**插件自有 Custom 配置**进入。
  - 空配置：settings 可读，`custom_url` 为空/未设置，且 ST `api_key_custom` 无条目或仅含插件自有条目（通常为空）。
  - 插件自有配置：`custom_url` 为网关 base 或本插件 relay 目标，且 ST `api_key_custom` 全部条目都属于插件自有值（chat 网关 key 的 `custom_keys`/信封 key，或本插件 relay 指纹）。
  - 第三方 URL、非插件 `api_key_custom` 条目（含用户自己保存的 key）：P0 拒绝非 chat 切换，UI 提示用户先自行清空 Custom URL/凭据后再接入；插件不覆盖、不删除、不持久化用户旧 secret。第三方直接切入留待 P1 评估。
- **relay credential**：服务端通过 ST SecretManager 写入 `api_key_custom` 的是随机 ≥128-bit、每用户绑定每进程轮换、仅对回环中继有效的 relay credential；响应体不回显，浏览器不接触。它不是网关凭据，不能调用网关数据面，也不改变“只经网关连接契约取回 key”的规则。
- **内存映射与单活跃 token**：relay credential 与当前绑定身份、`auth_generation`、登录凭据及 ST 用户目录关联。内存映射保存 token 校验材料（SHA-256）→ 当前用户绑定/目录；每绑定/用户最多一个活跃 token，替换时在同一用户锁内原子撤销旧映射并写入新映射，旧 token 立即 401；并发同步按用户锁串行。映射失败一律 401 fail-closed；不把 handle、root 或 URL 形状当鉴权。
- **`secret_id` 与 inactive 条目**：ST 1.19 `/generate` 可按请求体 `secret_id` 选中任意 `api_key_custom` 条目（含 inactive），只读回 active 值不足以保证实际发送的是哪条。设计约束：
  - 进入非 chat 的过程中（`/relay-sync` 提交时），删除 ST `api_key_custom` 中**所有插件自有 chat 网关 key 条目**（按 `custom_keys`/信封 key 值匹配、按条目 id 删除），信封仍保留当前网关 key 供切回 chat 重写；
  - `/relay-sync` 写入新 relay credential 后，删除除当前 active relay credential 外的**所有插件自有条目**（旧 relay 凭据 + 任何残留网关 key），并重新枚举确认 `api_key_custom` 只含当前 active relay credential（无 inactive 插件条目）；若发现非插件条目则 fail-closed（不删除、禁用非 chat、清插件 relay URL）；
  - 旧 `secret_id` 指向已删除/旧条目时 ST `readSecret` 返回空串或旧 relay credential，中继一律 401；不会选中网关 key 或用户 key；切回 chat 时同样先删 relay 条目再写当前网关 key。
- **单记录 `relay_ownership`（schema 待拍板）**：绑定信封扩展单一 `relay_ownership` 记录，字段至少覆盖 `base_url`、`face`、`active`（当前活跃 relay credential 的 SHA-256 指纹）、可选 `pending`（`target_base_url`、`face`、可选的 `new_fingerprint`）、可选 `history`（历史 relay 指纹，有界）；**relay credential 在信封中只存指纹，不存明文**。`custom_keys` 继续按 v3 管理 chat 网关 key（raw 值，≤8，仅 chat 状态）；relay 指纹不进入 `custom_keys` 的 LRU。旧 relay 凭据被替换后进入 `history`，淘汰前先按指纹匹配 ST 条目并删除；任何路径不得淘汰当前活跃 relay 指纹。
- **归属判定（统一规则）**：
  1. **URL 归属**：只有 settings `custom_url` 字节等于 `relay_ownership` 记录的插件写入 relay 目标 URL（active base 或 pending target）时，才允许清理/重写/同步该 URL；否则视为用户配置不碰。
  2. **secret 归属**：ST `api_key_custom` 条目值匹配以下任一才属于插件自有：信封当前网关 key、`custom_keys` 历史网关 key、`relay_ownership.active/pending/history` 的 SHA-256 指纹。清理按条目 id 删除并读回确认；非插件条目绝不删除。
  3. **非插件条目**：P0 非 chat 前置态禁止其存在；若运行中发现（用户手动添加/旧版本残留），fail-closed：撤销映射、清插件 relay URL、禁用非 chat，保留用户条目。
- **删除/写入后读回校验**：ST `deleteSecret` 删除 active 条目时会在无 active 时重新激活剩余数组第 0 项。任何插件触发的 `api_key_custom` 写入、删除或轮换后都必须重新枚举校验：chat 必须 active 等于信封当前网关 key；非 chat 必须 active 等于本进程当前 relay credential 且不存在任何 inactive 插件条目；不匹配立即 fail-closed（撤销映射、禁用 relay、必要时清插件 relay URL 并记录待修复），不得假设删除只影响目标值。`refreshKey` / `retryCustomSync` 识别当前模式，非 chat 模式绝不把网关 key 覆盖进 `api_key_custom`。
- **写入协议与 partial 处理**：
  - `/apply-model` 非 chat 仅做 prepare：在每用户目录锁内验证中继已绑定固定端口、settings 可读、无自定义注入、`custom_prompt_post_processing` 非启用、前置态为空或插件自有；写入 `relay_ownership.pending`（目标 `base_url/face`）并落盘；**不要求当前 URL 等于目标、不写 `api_key_custom`**。
  - UI 持久化 `custom_model`/`custom_url` 后统一调用 `POST /relay-sync`（relay credential 唯一写路径）。`/relay-sync` 在用户锁内：核对 settings `custom_url` 等于 pending target 或 active base、active `api_key_custom` 为空或插件自有；生成新 relay credential；把 `pending.new_fingerprint` 落盘；写 `api_key_custom` 并读回确认 active 等于新凭据；删除所有其他插件自有条目（chat 网关 key + 旧 relay）并读回确认只剩当前 active relay credential；更新 `relay_ownership.active`（指纹）、清除 pending；**secret 写入、旧条目清理与信封 active 归属都确认后才激活内存映射**。任一步失败返回失败/partial、撤销旧映射、不激活新映射、不回显凭据；pending/新指纹保留供启动清理与重试。
  - 重复 `/relay-sync`：若当前进程活跃 relay credential 与 `relay_ownership.active`、settings、active `api_key_custom` 且无其他插件条目完全一致，直接返回已同步，不重复写 secret；否则按上述轮换。
  - 崩溃窗口：写 URL 后、写 relay credential 前中断（`relay_ownership.pending` 存在、URL 等于 pending target、active key 为空或插件旧值），启动清理在 bind 失败时清 URL 并按归属删插件条目；bind 成功时按 §4.2 由服务端补全/回滚；在补写完成前 fail-closed，不把旧网关 key 当非 chat 凭据。
- **退出登录/重绑/失效清理**：先撤销内存映射；relay 模式下先清插件写入的 relay URL，再按归属删除插件自有 `api_key_custom` 条目（网关 key 与 relay 指纹）并读回确认；清除 `relay_ownership` 对应归属；用户自有条目不动。

### 4.4 中继路由与模型列表

- `POST /<face>/v1/chat/completions`，`face ∈ {responses, anthropic}`；`chat` 不接受走中继。
- `GET /<face>/v1/models`：为 ST `/api/backends/chat-completions/status` 的 Custom 模型列表请求提供服务。中继用当前绑定的 `login_credential` 调 `GET https://gateway.apercus.ai/api/plugin/me/models`（复用 `gateway-client.fetchModels` 的严格校验/投影，不重新定义网关字段），按 `protocol_faces` 是否含当前 face 过滤，投影为 `{ object: "list", data: [{ id: name, object: "model" }] }`；失败返回固定错误、不回显上游正文，不混入其他面的模型。
- 其他方法、路径、带 query 的请求、未知 face 一律 404/405，不读取体；路径按原始 URL 精确匹配，不做宽松解码。

### 4.5 请求准入与安全边界

按顺序执行，任一失败即本地拒绝、不发上游：

1. Host 头严格等于 `127.0.0.1:<固定端口>`（含端口；精确比对）。
2. 拒绝带 `Origin` 或任何 `Sec-Fetch-*` 的请求：浏览器页面不能直接调用中继；只允许 ST 服务端的非浏览器 fetch。
3. 方法/路径精确匹配；`Content-Type` 必须 `application/json`（可带 charset）；`GET /<face>/v1/models` 允许无体。
4. `Authorization` 必须是 `Bearer <relay credential>`，形状校验（非空、≤512、无控制/换行）；**先校验 credential（不读请求体）**，失败 401，不请求上游、不打印/回显 credential。
5. 读取请求体有界（32 MiB），超限 413；拒绝路径不解析/不回显请求体。
6. 请求体是 JSON 对象并通过对应适配器字段/结构校验；不合法 400 固定错误。`GET /models` 同样要求有效 credential。

发往网关的请求只带固定构造头：`Content-Type: application/json`、`Accept: application/json` 或 `text/event-stream`、`Authorization: Bearer <当前绑定网关 key>`；anthropic 路径可带固定 `anthropic-version: 2023-06-01`。不转发 ST 的其他请求头（Cookie、CSRF、Origin、User-Agent 等不透传）。中继不写任何 ST secret（写入只走 `/apply-model`（chat 网关 key）、`/relay-sync`（relay credential）与清理路径，均在插件正常登录态下由服务端执行）。

### 4.6 上游调用、流式转发与 ST 兼容错误

- `fetch` 目标为编译期常量 `https://api.apercus.ai` + 固定路径，`redirect: 'error'`；不重试（网关自身是否换道重试以网关现行契约为准；中继重试会重复计费/语义不清）。
- 客户端断开（ST 取消生成/停止）立即 abort 上游 fetch 并销毁响应；不把取消转成成功结束。
- 流式逐块读出、按增量处理并立即写回，不缓冲完整回复；SSE 单事件上限 4 MiB；写回遵守背压。非流式响应有界读取并校验 JSON 形态。
- 上游非 2xx：不读取/不回显上游错误正文与响应头；按固定错误表返回（§5）。成功响应也校验 Content-Type 与形态：`stream=true` 期望 `text/event-stream`，非流式期望合法 JSON 对象；不符合（含网关已知直通残余、非流式 200 内嵌 `response.failed`/错误对象）统一固定失败，不伪装成功。
- **200 提交前错误门控**：流式请求先不写 200 头；收到上游首个有效协议事件/内容前若发现错误或非法事件，转为 HTTP 非 2xx 固定错误，让 ST 走 `!response.ok` 路径。首个合法内容事件后再提交 200 并流式输出。
- **流中错误（ST 已知限制）**：200 提交后，ST 1.19.1 的 `tryParseStreamingError` 可能吞掉异常并把部分输出当正常结束；`forwardFetchResponse` 没有源流错误监听；ST 流式路径还可能把上游 401 改写成 400。因此中继：
  - 不突然 destroy ST 响应（避免未处理流错误导致 ST 服务端异常）；
  - 流中错误时输出固定 OpenAI error 事件并终止（不再写 `[DONE]`），但不承诺 ST 把已产生部分输出标为失败；
  - 真实 ST 流式失败行为必须作为启用非 chat 面前的 P0 门控（§8 阶段 1B）。
- 不记录请求体、响应体、relay credential、Authorization、prompt/回复内容；日志最多记录路由、状态类别、耗时、字节数。

### 4.7 key 刷新与会话同步

- 网关 key 只在绑定信封（`apercus_gateway`）维护；中继每次从绑定读取当前 key。上游 401 时中继可凭 `login_credential` 走现有 `gateway-client.fetchMeKey` + `refreshKey` 刷新流程（不重发本次模型请求，避免重复计费），更新信封后返回固定 401；下一次请求使用新 key。刷新失败或登录失效走既有失效清理路径。
- `refreshKey` / `retryCustomSync` 必须识别当前 `api_key_custom` 是否为 relay credential：当 `custom_url` 指向中继且活动值是 relay credential 时，不得把网关 key 同步写进去；当 `custom_url` 指向网关 base 且活动值是插件自有网关 key 时，保持现有同步逻辑。用户自有值始终不动。
- `/status` 探活、Custom 同步、`/release-custom-key`、`/logout` 的归属判断必须同时覆盖网关 key 与 relay credential；用户第三方 URL/值不动。
- ST/插件重启后固定端口不变、relay credential 轮换：bind 成功且归属核对通过时由服务端 `init()` 按 §4.3 写入协议完成轮换（不依赖 UI 加载）；UI 加载/状态刷新触发受保护的 `POST /relay-sync` 做幂等确认/补同步。若用户已改成第三方 URL/值，立即撤销 relay 映射，不覆盖、不写入并禁用 relay 面。

### 4.8 协议翻译

翻译层放在服务端纯逻辑模块（例如 `server/relay/adapters.js`，仅 Node 原生能力，可被 `node:test` 直接驱动），HTTP/回环代码只做传输与准入。每个 face 只接受经过核实的字段子集；**未知/不支持且影响语义的字段必须 400 拒绝，不能静默丢弃**。

#### 4.8.1 通用输入约束

- `model`：非空字符串（≤512）；`messages`：数组，元素 `{role, content}`；`stream`：可选布尔，默认 false。
- `messages` 中 `system` / `developer` 仅允许开头连续块（P0），映射到目标协议顶层系统指令；出现在首个非 system 消息之后，400 拒绝（不改变作用域）。**已知冲突**：ST 默认作者注/世界书 depth 注入会产生非开头 system 消息，P0 会 400；见 §4.9 设置检查与 §6.3 残余。
- ST 可能生成 `presence_penalty` / `frequency_penalty` 等默认 0 字段：默认/空时省略；非默认且目标面不支持的，400 拒绝。
- `n`：只接受缺省或 1；大于 1 首期拒绝。
- `logit_bias`、`logprobs`、`seed`、`top_k` 等目标面未核实字段：出现且非空时拒绝。
- `max_tokens`：ST 1.19.1 Custom 前端只发送 `max_tokens`，P0 以它为输出上限字段；目标协议要求输出上限而请求缺失时 400，绝不编造上限；必须正整数。`max_completion_tokens` 不在 Custom 前端路径，出现时按未核实字段拒绝（P1 再核实）。
- 数值与序列限制按目标协议公开规范校验（temperature/top_p 范围、stop/stop_sequences 数量与元素类型、字符串长度上限）；不把 OpenAI 宽范围直接透传给更严格的协议。
- `messages[].content`：字符串或数组部件；P0 只接受文本部件（`type:"text"`）；图片/音频/未知部件在能力开启前 400 拒绝。
- 附件/工具/reasoning/response_format 等按 §4.8.5 能力表处理；首期不支持的能力在请求携带时显式报错。
- 中继实际收到的 Custom `requestBody` 字段：`messages`、`model`、`temperature`、`presence_penalty`、`frequency_penalty`、`top_p`、`max_tokens`、`stream`、非空 `logit_bias`、非空 `stop`、多 swipe 时的 `n`、条件出现的 `logprobs`/`top_logprobs`，以及 `custom_include_body` 注入的键；**Custom 服务端不包含 `reasoning_effort`/`verbosity`/`custom_prompt_post_processing`，且 `top_k`/`seed`/`max_completion_tokens` 为 undefined 被省略**；工具字段仅在工具调用开启时由 ST 注入。适配器只接受允许字段：`presence_penalty`/`frequency_penalty` 默认 0 时省略，空/未设置 `logit_bias` 省略，空 `stop` 视为未设置；其余不支持的非空字段（工具、`response_format`、`logprobs`/`top_logprobs`、`seed`、`top_k`、`n>1`，以及 `custom_include_body` 注入的 `reasoning_effort`/`verbosity` 等）按能力表固定拒绝，不因 ST 默认附带字段误判。
- 空数组 `stop` 视为未设置；`stream` 必须与产出 SSE/JSON 响应一致。

#### 4.8.2 `responses` 适配器（OpenAI Chat ⇄ OpenAI Responses）

> 依赖：网关 `POST /v1/responses` 挂载并可用前，此适配器只做离线 fixture/单测，不进入 `VERIFIED_FACES`。

请求映射：

| 输入（ST chat） | 输出（gateway responses） | 约束 |
|---|---|---|
| 开头 `system` / `developer` | `instructions`（按顺序拼接） | 只接受开头连续块；后续出现 400 |
| `user` / `assistant` | `input` 项数组（文本内容块） | 文本保序、角色/内容不丢 |
| assistant `tool_calls` | `function_call` 输出项 | P1；id/name/arguments 保真 |
| `role: 'tool'` | `function_call_output` 项 | P1；`tool_call_id` → `call_id` |
| `model` | `model` | 原样（网关校验合法性） |
| `max_tokens` | `max_output_tokens` | 映射；缺省/非法按 4.8.1 |
| `stream` | `stream` | 透传布尔 |
| `temperature` / `top_p` | 同名 | 仅给出时映射，按 Responses 规范校验 |
| `stop` | 无对应字段 | 带非空 `stop` 时 400（不静默丢弃） |
| `tools` / `tool_choice` | Responses 对应形状 | P1 |
| `response_format` | `text.format` | P1；未核实前拒绝 |
| 其他顶层字段 | 无 | 显式忽略清单之外 400 |

硬性约束：

- 永远不发送 `previous_response_id`、`conversation`、`background`；总是无状态独立请求，`store: false`。
- 不发送 `stream_options`。
- 响应 `model` 网关归一后按原值回填；缺失时使用请求的 `model`。

响应处理：

- 非流式（HTTP 200 也严格校验）：
  - `status === 'completed'`：提取 `output` 中的 `message` 文本 / `function_call`；有工具调用 `finish_reason: 'tool_calls'`，否则 `'stop'`。
  - `status === 'incomplete'`：`incomplete_details.reason === 'max_output_tokens'` → `length`；`'content_filter'` → `content_filter`；其他/缺失原因按固定失败。
  - `status === 'failed'` / `'cancelled'` / 顶层非空 `error` / 缺失或非法 `status` / 未知状态 / 未知 output item 类型：固定失败（502 类），绝不组装空成功 completion。
  - `output` 为空的 completed 按空文本完成（保留真实终态）；错误字段存在必须优先失败。
- 流式：解析 `response.*` SSE，未知/忽略事件不产出正文。
  - `response.created` / `response.in_progress` 等仅作状态忽略；
  - `response.output_text.delta` → `choices[0].delta.content`；
  - `response.output_item.added` / `response.function_call_arguments.delta` → `choices[0].delta.tool_calls[]`（P1；按 item 维护 id/name/arguments）；
  - `response.completed` → 按 `response.status` 走终态校验后输出终止 chunk（`finish_reason`、usage）再 `[DONE]`；
  - `response.failed` / `response.incomplete` / `error` / 非法终态 → 不补成功终止态；首内容前转 HTTP 非 2xx，已提交后按流中错误；
  - 未知事件忽略，不当文本；重复/缺失终止事件按非法流。

#### 4.8.3 `anthropic` 适配器（OpenAI Chat ⇄ Anthropic Messages）

请求映射：

| 输入（ST chat） | 输出（gateway messages） | 约束 |
|---|---|---|
| 开头 `system` / `developer` | 顶层 `system`（字符串或文本块，按顺序） | 只接受开头连续块；后续出现 400 |
| `user` / `assistant` | `messages`（仅 user/assistant） | 相邻同角色可合并为多 block 消息，保持内容顺序 |
| 文本内容 | `content` 字符串/文本块 | 不丢文本 |
| 图片 data URL | `image` block（base64 + media_type） | P1；仅核实后的 `data:` URL，http(s) 首期拒绝 |
| assistant `tool_calls` | `tool_use` block（id/name/input） | P1；arguments JSON 解析失败 400 |
| `role: 'tool'` | user 消息中的 `tool_result` block | P1；`tool_call_id` → `tool_use_id` |
| `model` | `model` | 原样 |
| `max_tokens` | `max_tokens` | Anthropic 必填；缺失/非法 400，不自造（ST 1.19.1 Custom 前端发送 `max_tokens`） |
| `temperature` / `top_p` | 同名 | Anthropic 范围更窄，越界 400；仅给出时映射 |
| `top_k` | 同名 | P1；ST Custom 前端不发送，出现时 P0 拒绝 |
| `stop` | `stop_sequences` | 字符串/数组归一；数量/元素校验；空数组省略 |
| `stream` | `stream` | 透传 |
| `tools` / `tool_choice` | Anthropic 工具形状 | P1；`parallel_tool_calls` 等未核实字段拒绝 |
| 其他顶层字段 | 无 | 显式忽略清单之外 400 |

响应处理：

- 非流式：校验 `content` 数组、`stop_reason`、`usage`，把 `text` / `tool_use`（P1）投影成 `chat.completion`，未知 block 类型不冒充文本；`stop_reason` 映射：
  - `end_turn` / `stop_sequence` → `stop`
  - `max_tokens` / `model_context_window_exceeded` → `length`
  - `tool_use` → `tool_calls`
  - `refusal` → `content_filter`
  - `pause_turn` → 固定失败（需要继续生成的暂停态，P0 不伪装完成；P1 评估续写）
  - 未知非空值 → 固定失败；缺失 `stop_reason` 按非法响应处理。
- 流式：
  - `message_start` 初始化 id/model/usage；`ping`/未知事件忽略；
  - `content_block_start`（text / tool_use / thinking）建立块状态；`thinking` 在 ST 字段未核实前不映射正文；
  - `content_block_delta`：`text_delta` → `delta.content`；`input_json_delta` → `delta.tool_calls[].function.arguments`（P1）；`thinking_delta` 不冒充正文；
  - `content_block_stop` 仅关闭块状态，不是流终止；
  - `message_delta`：`stop_reason` 可能为 null——null 不终止，只更新 usage；只记录非空 `stop_reason`；
  - `message_stop` 必须有来自 `message_delta` 的非空 `stop_reason` 并按上面映射输出终止 chunk；**没有可用 stop_reason 一律按失败**（即使已有内容/工具调用，也不得按 `stop` 收口）；
  - `error` 事件 → 错误终态，不追加 `[DONE]`。
- 网关已把部分内容策略拒绝归一为 HTTP 400 `upstream_rejected` 或带内错误帧；中继按错误处理，不依赖原生 `refusal`。

#### 4.8.4 usage 映射

- 目标 usage 字段固定 `prompt_tokens`、`completion_tokens`、`total_tokens`（整数、非负）；可选 details 仅在核实后透传，不伪造。
- Anthropic → chat：`prompt_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`（缺失 cache 字段按 0，输入必须非负整数）；`completion_tokens = output_tokens`；`total_tokens = prompt_tokens + completion_tokens`。形态不符按非法响应处理。
- Responses → chat：`prompt_tokens = usage.input_tokens`，`completion_tokens = usage.output_tokens`，`total_tokens = usage.total_tokens`（缺失取前两者之和）；`input_tokens_details.cached_tokens` / `output_tokens_details.reasoning_tokens` 仅作可选 details 透传。
- 上游未提供 usage 时省略 usage 字段，不合成 0；提供但类型非法按非法响应处理。测试 fixture 固定断言每个映射（含 cache tokens）。

#### 4.8.5 分阶段能力矩阵

| 能力 | P0（首个可用版本） | P1（验证后开启） |
|---|---|---|
| 纯文本系统指令 + user/assistant，流式 + 非流式 | 必须 | — |
| temperature/top_p/输出上限/stop 校验与映射 | 必须 | — |
| anthropic `top_k` | ST Custom 前端不发送，出现即 400 | 核实来源与范围后再开 |
| 工具/函数调用 | 请求携带即固定 400 拒绝，不静默丢 | 映射 tools/tool_choice/tool_use/tool_result，补全量测试与流式 tool 参数状态机 |
| 图片（data URL） | 请求携带即 400 | 核实 gateway 与 ST 图片编码后开启 |
| reasoning/thinking | 不透传、不伪造；按显式拒绝清单处理 | 核实字段与 ST 解析后再开 |
| `response_format` / `stop`（Responses）/ `n>1` / `logit_bias` / `seed` / `logprobs` | 固定 400 | 逐项核实 |
| 工具声明与网关工具准入 | 不触发工具声明路径（纯文本） | 开启后遵守网关工具准入策略 |

P0 目标是让只有 `anthropic` / `responses` 面的文本模型完成正常对话与流式输出；未验证能力不得由 UI 宣称支持。`anthropic` 可作为首个可交付面；`responses` 需网关已挂载且通过门控。**已知交互**：`docs/memory-retrieval.md` 经 ST Chat Completions 带 `tools` 发搜索请求，非 chat 面 P0 会 400；ST 函数工具、token 概率、多 swipe 与 B2 同样不支持，UI 确认前必须提示。

### 4.9 ST 设置写入、UI 与现有清理逻辑

沿用 v3 模型接入确认流程，不偷偷改 source：

1. 用户选择模型；多面模型展示将使用的面（例如 `anthropic`）。
2. **前置态检查**：非 chat 面只允许从空 Custom 配置或插件自有配置进入（§4.3）；若检测到第三方 URL 或非插件 `api_key_custom` 条目，阻止并提示用户先自行清空 Custom URL/凭据（插件不删除用户配置）；用户确认后才继续。
3. 确认弹窗写明将写入的 ST 设置（`custom_url`、`custom_model`、是否需要切换 Custom 源）与凭据种类（chat＝网关 key；非 chat＝relay credential）；说明非 chat 会删除 ST `api_key_custom` 中的插件自有旧网关 key/旧 relay 条目（信封保留网关 key 供切回 chat），且 P0 不支持工具/图片/reasoning/memory 检索、默认作者注/世界书 system 注入会 400、`custom_prompt_post_processing` 必须为 `NONE`；用户确认后才写。
4. 写入顺序（沿用 v3 `persistSettings()`：原生 `saveSettings()` + 等待 `SETTINGS_UPDATED`；不确定/未确认时回滚或停止，不继续写凭据）：
   - **非 chat 面 `/apply-model` 仅 prepare**：UI 在改 `custom_url` 前调用 `POST /apply-model`（非 chat 只做 prepare），服务端在每用户目录锁内验证中继已绑定固定端口、settings 可读、无自定义注入、`custom_prompt_post_processing` 未启用、前置态为空或插件自有；写入 `relay_ownership.pending`（目标 relay base URL/face）并确认落盘；**不校验当前 `custom_url` 等于目标**（此时尚未改设置），不写 `api_key_custom`。任一项不满足直接拒绝，UI 不得先改 `custom_url`。
   - UI 把 `oai_settings.custom_model` 设为模型名，`custom_url` 设为：
     - `chat`：`https://api.apercus.ai/v1`（既有行为）；
     - `anthropic`：`http://127.0.0.1:17861/anthropic/v1`；
     - `responses`：`http://127.0.0.1:17861/responses/v1`；
   - 调用 `persistSettings()`；保存不确定/失败时按 v3 规则恢复并停止（已写入的 pending 保留待修复或由清理路径处理，不继续写凭据）；
   - 保存成功后，非 chat 面统一调用 `POST /relay-sync` 完成提交：服务端核对当前 `custom_url` 等于 pending target（或 active base）、当前 active `api_key_custom` 为空或插件自有，按 §4.3 写入协议写 relay credential、清理 ST `api_key_custom` 中所有旧插件条目（含 chat 网关 key 与旧 relay）、确认只剩当前 active relay credential、更新 `relay_ownership.active` 并清除 pending；**`/relay-sync` 是 relay credential 唯一写路径**；chat 面仍走既有 `POST /apply-model` 写网关 key（并清理 relay 条目/撤销映射）；**中继 bind 失败时 `/apply-model` 与 `/relay-sync` 对非 chat 均拒绝**；
   - **失败/不确定回滚**：不得把旧网关 key 写回仍指向中继的 `api_key_custom`；若旧值是插件网关 key，先确认 `custom_url` 已恢复网关 base 才能恢复，否则清除插件自有凭据/URL，或保留 pending 供启动与 `/relay-sync` 修复，同时 UI 禁用非 chat 面；P0 不接触用户自有 secret；
   - 仅当用户确认切源时，才通过 ST 原生切换入口改 `chat_completion_source`。
5. **非 chat 面硬性拒绝用户自定义注入**：`custom_include_body`、`custom_exclude_body`、`custom_include_headers` 任一非空时，禁止应用/切换到非 chat 面（确认前提示阻止，`/apply-model`、`/relay-sync`、`/status` 设置检查都拒绝）；这些字段会覆盖 `stream`/`model`/`messages`/Authorization 等语义或造成 ST 与中继响应类型判断不一致。`custom_prompt_post_processing` 非 `NONE` 时同样拒绝/要求关闭（ST 服务端会重排 messages）。这些值也会随浏览器请求进入 ST 服务端（`custom_include_headers` 在 Authorization 合并之后覆盖）；设置检查只是前置，运行时由中继按最终请求体/响应形态 fail-closed 校验（错误凭据被覆盖则 401 不转发），残余见 §6.3。
6. 固定端口与 relay credential 同步：ST 设置保存固定回环端口 URL；服务端 `init()` 做启动归属核对/清理，并在 bind 成功且归属匹配时完成本进程轮换；ST/插件重启后 UI 加载触发受保护的 `POST /relay-sync` 幂等确认；用户改成第三方 URL/值时立即撤销 relay 映射，不覆盖、不写入并禁用 relay 面。中继状态/可用面通过 `GET /status` 的 `relay` 字段发现（`{ base_url, faces }`，形状待拍板），不新增 `/relay-info`。
7. 退出登录/失效清理：按 §4.3 归属规则清理插件拥有的 `api_key_custom`（网关 key 或活跃/旧 relay credential 条目）与插件写入的 relay `custom_url`；先撤销映射、先清插件 relay URL，再按归属删除插件条目并读回确认 active 不含插件值；不把 ST 复活的历史网关 key 发往回环；用户自有配置保留。
8. 浏览器侧：不写 `localStorage` / `sessionStorage`；`custom_url` 只含 loopback 地址与 face，不含 key/credential；敏感值只在 ST 服务端 secret（v3 既有命名空间与 `api_key_custom`）。relay credential 由 `/relay-sync` 经 ST SecretManager 写入，不经过浏览器/前端状态。
9. 现有 v3 UI 清理逻辑（`isGatewayCustomTarget`、`isNonGatewayCustomUrl`、`cleanupCustomKey`、预设切换清理）必须把“插件自有的固定 relay URL + relay credential”识别为合法目标，不能在生成前/预设切换时误删 relay credential；当前 `isNonGatewayCustomUrl` 会把任何非 `api.apercus.ai` HTTPS 目标（包括 `127.0.0.1` 中继）判为非网关，实施时必须增加精确的插件自有 relay 目标分支，并继续在切换到第三方 URL 时按归属清理（先撤销 relay token）。非 chat 面禁用防截断分节（B2），不注入 `apercus_antitrunc*`。

### 4.10 状态与能力发现

- `GET /status` 的 `connected` 继续固定 `false`，`/status.protocols` 保持现有全 `false` 语义，不把适配器可用显示成“已接通”。
- `GET /status` 增加受登录态保护的 `relay` 字段（草案 `{ base_url, faces }`，形状待拍板），返回固定中继 base 与**服务端求出的可用 face 交集**（已落地/已验证适配器 ∩ 中继可用；不暴露内部常量名）；不新增 `/relay-info` 路由。UI 的模型选择条件用 `protocol_faces ∩ status.relay.faces`，不依赖 `/status.protocols`，也不单独读取 `VERIFIED_FACES`。
- 模型目录仍只展示网关返回的协议面；目录展示不等于可连接；`/status` 返回字段如需变化另走 docs PR。

## 5. 错误处理

中继本地错误使用 OpenAI 风格错误信封（供 ST 解析）：`{ error: { code, message } }`，HTTP 状态与固定文案（`relay_*` code 名称待拍板，先作为草案）。上游状态映射如下（不读取/不回显上游正文；`Retry-After` 仅在网关给出且为安全数值时透传）：

| 场景 | 状态 | code（草案） | 说明 |
|---|---|---|---|
| 缺/坏 relay credential、无效/过期 | 401 | `relay_unauthorized` | 不请求上游 |
| 非 JSON/结构不合法/不支持语义字段 | 400 | `relay_invalid_request` | 固定中文文案，按能力类别说明，不回显上游 |
| 请求体超限 | 413 | `relay_payload_too_large` | 不解析 |
| 未知路径/方法/face | 404 | `relay_not_found` | 与未知路由同形 |
| 中继并发上限 | 503 | `relay_busy` | 固定文案，短可重试；不排队 |
| 上游 400 | 400 | `relay_upstream_rejected` | 固定文案（含上游参数/内容拒绝归一） |
| 上游 401 | 401 | `relay_upstream_unauthorized` | 可触发绑定 key 刷新，但不重发本次请求；ST 流式路径可能显示为 400 |
| 上游 403 | 403 | `relay_upstream_forbidden` | 固定文案（额度/权限拒绝） |
| 上游 404 | 404 | `relay_model_unavailable` | 固定文案（模型不存在/不可用/no_channel） |
| 上游 408/504 | 504 | `relay_upstream_timeout` | 固定文案 |
| 上游 413 | 413 | `relay_upstream_too_large` | 固定文案 |
| 上游 422 | 422 | `relay_upstream_invalid` | 固定文案（含 `quota_amount_invalid` 等） |
| 上游 429 | 429 | `relay_rate_limited` | 固定文案；安全数值型 Retry-After |
| 上游 5xx / 网络错误 | 502/503 | `relay_upstream_unavailable` | 固定文案；取消/断连不重试 |
| 上游 2xx 但形态非法/缺失必填/非流式 200 失败体 | 502 | `relay_upstream_invalid_response` | 含 Responses 非流式 `response.failed` 等直通残余；绝不伪装成功 |
| 流已开始后的上游错误/断流 | 已提交 200 | `relay_stream_failed`（带内错误帧） | 不追加 `[DONE]`；ST 1.19.1 可能仍展示部分输出（§4.6/§6.3），不宣称修复 ST 限制 |

上游成功响应只回传协议规定内容（流式 `text/event-stream`）；不向 ST 回传上游响应头（除必要的 `Content-Type`）。所有错误路径不携带 key、relay credential、Authorization、上游错误原文。

## 6. 安全边界、部署前置与已知残余

### 6.1 安全边界

- 目标固定：中继只访问 `https://api.apercus.ai` + 固定路径（`/v1/responses`、`/v1/messages`）；模型列表只访问 `https://gateway.apercus.ai/api/plugin/me/models`；无 URL/主机/端口参数；不跟随重定向。
- 回环隔离：只 bind `127.0.0.1`；固定编译期端口且无备用端口；Host 精确校验；拒绝浏览器来源头（`Origin`、`Sec-Fetch-*`）；不设 CORS；响应加 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 凭据：chat 面按 v3 在 `api_key_custom` active 条目持有网关 key；进入非 chat 时删除 ST `api_key_custom` 中所有插件自有网关 key 条目（信封保留网关 key），active 与其余插件条目只允许是当前进程 relay credential（旧 relay 条目在轮换后删除）。非 chat 网关 key 只在 ST 服务端绑定信封/内存中，不进入 ST Custom 源 secret、不进入 loopback 请求/响应/日志/错误体；上游只接收网关 key。ST Custom secret 写入只走服务端 `/apply-model`（chat 网关 key）、`POST /relay-sync`（relay credential）与清理路径，不向浏览器回显。
- `secret_id` 约束：P0 非 chat 前置态禁止非插件 `api_key_custom` 条目；进入非 chat 及每次轮换后清理插件旧条目并校验只剩当前 active relay credential，防止 ST 1.19 请求体 `secret_id` 选中历史网关 key/旧 relay 条目。
- 请求体/响应体：有界读；流式不整包缓存；非流式响应有界；错误不回显上游正文/头；不持久化。
- 身份：中继凭 relay credential 解析到当前绑定；插件正常路由只从 `req.user.directories` 取身份；启动清理/轮换通过 ST users 模块目录枚举逐用户按精确归属处理；不回落默认用户；多用户依赖 ST `enableUserAccounts`。
- 不假装成功：不支持字段固定 400；适配器未核实面不可选；失败/非法响应（含 HTTP 200 失败体）固定错误；不自动换面/重试；流中错误按 ST 兼容限制如实记录。
- 本地威胁模型：同一 OS 用户下的本地进程本就可读取 ST 配置/secret；中继不扩大该边界。**但 ST 自定义源本身信任请求体 `custom_url` 与 `secret_id`**：同源脚本/XSS/恶意扩展/拿到认证与 CSRF 的客户端可让 ST 服务端把当前 `api_key_custom`（chat 面为网关 key，非 chat 面为 relay credential）带到任意 URL；`/apply-model` 的 settings 检查无法阻止。该暴露是 ST Custom 源/v3 固有行为，只能靠可信本机/认证反代 + `hostWhitelist` + CSRF 前置降低。

### 6.2 部署前置（Phase 0 起硬性，不满足不得启用非 chat）

- ST 必须启用访问认证（ST 用户账号或可信认证反向代理），不得在未认证的本地/LAN/公网暴露 `/api/backends/chat-completions/generate`、插件路由与 CSRF token；`hostWhitelist` 仅允许可信主机；CSRF 保持启用；SillyTavern 只部署在可信本机或认证反代之后。默认 `enableUserAccounts: false` 时只有共享默认用户目录/凭据，不能宣称多用户隔离；反代单 principal 不能替代 ST 用户边界。
- ST `requestProxy.enabled: true` 时，`127.0.0.1`（及 `localhost`）必须列入 `requestProxy.bypass`，否则 ST 服务端发往中继的请求可能经代理送出 relay credential/正文；插件无法覆盖 ST 全局 Agent。**该项与下一项是部署前置人工检查单与真实 ST 门控项**：插件代码不读取 ST `config.yaml`、不依赖未文档化配置模块，也不以无法确认的配置自动放行；未确认满足不得启用非 chat 面。
- ST `privateAddressWhitelist.enabled: true` 时，`allowedRanges` 必须保留 `127.0.0.0/8`（默认包含）；否则 ST 服务端到中继的 fetch 会被拦。同样由部署检查单与真实 ST 门控确认。
- 固定端口方案要求同机只有一个 ST 实例启用非 chat 面；多实例/端口被占时 fail-closed，不换端口。
- Gateway 仓库 `POST /v1/responses` 必须已挂载并有可用目标模型，才能启用 responses 面；未挂载时仅 anthropic 可作为首个 P0 面。

### 6.3 已知限制与残余风险

- **流中错误呈现受 ST 限制**：200 提交后 ST 会吞掉流内 error 帧异常并可能保存部分输出；中继只能避免 200 前可预知错误、避免非法响应被当成功，不能在不修改 ST 的前提下保证流中失败一定显示为失败。真实 ST 冒烟必须先验证这一点再启用非 chat 面。
- **固定端口被抢占/旧配置**：插件绑定固定回环端口失败时非 chat 面 fail-closed，不换端口；启动清理按 §4.3 归属规则，先清插件 relay URL，再删插件条目并读回校验。清理失败/旧标签页仍发请求时，被占端口可能收到请求正文与已失效旧 relay credential；若清理失败且磁盘仍处于 pending 或 ST 复活历史网关 key，还可能收到插件旧网关 key（无法在本机文件写入失败时由插件单方面阻止）。P0 非 chat 不保留用户自有 key 条目，因此不会泄露用户第三方 key；若用户绕过前置在非 chat 状态下手动添加非插件条目，清理不删该条目但会清 relay URL 并禁用非 chat，残留风险由用户自行添加造成。进程重启后 relay credential 轮换，后续进程不接受旧凭据。
- **ST 信任请求体 `custom_url` / `secret_id`**：ST `/generate` 用浏览器提交的 `custom_url` 决定发送目标，并按 `secret_id` 选条目。同源脚本、XSS、恶意扩展或拿到认证与 CSRF 的客户端可把 chat 面的网关 key（或非 chat 面的 relay credential）重定向到任意 URL；`/apply-model` 校验 settings 不能防止。非 chat 已清理插件旧网关 key/旧 relay 条目，但无法阻止 ST 的任意 URL 信任本身；若该威胁在范围内，需把 chat 也移入中继（D2）或推动 ST 侧 allowlist。
- **ST 请求代理/私有地址与认证配置**：`requestProxy.enabled` 未 bypass loopback 或 `privateAddressWhitelist` 删除 loopback 时，中继不可用或存在外发风险；ST 未启用认证/可信反代、hostWhitelist 过宽或 CSRF 关闭时，上述 `custom_url` 暴露可被未认证客户端利用。均为 Phase 0 硬前置。
- **ST 自定义注入**：`custom_include_body`/`custom_exclude_body`/`custom_include_headers` 非空时禁止非 chat 面；用户绕过 UI、旧标签页或预设仍可让这些字段随请求进入 ST 服务端——`custom_include_headers` 可覆盖 Authorization（凭据不匹配即 401 fail-closed，不转发），`custom_include_body`/`custom_exclude_body` 可改 `stream`/`model`/`messages` 等语义，中继按最终请求体与响应类型校验拒绝非法组合，但仍可能有语义偏差。
- **system 注入与 ST 默认功能**：作者注/世界书 depth 注入默认 role 为 system，Custom 源原样透传；P0 只接受开头连续 system/developer，因此这类默认配置会 400。非 chat 设置检查要求 `custom_prompt_post_processing` 为 `NONE`，确认弹窗和门控清单必须覆盖该场景；用户需把注入角色改为 user/assistant 或关闭相关注入；P0 不静默改写消息作用域。
- **`secret_id` 与 ST secret 历史**：ST 1.19 `/generate` 支持请求体 `secret_id` 选择 inactive 条目；设计通过进入非 chat 删除插件网关 key、每次轮换删除旧插件 relay 条目、P0 拒绝非插件条目来消除历史条目选中风险。若用户绕过 UI 在非 chat 期间手动添加非插件 `api_key_custom` 条目或使用旧标签页指定旧 id，ST 可能把空串/旧 relay 凭据/用户自加条目发给中继；中继按 relay credential 校验拒绝（401），端口被占时仍有请求正文/该条目泄露残余，设置检查与真实 ST 门控覆盖 `secret_id` 场景。
- **能力差距与交互**：非 chat 面 P0 不支持工具调用、图片、reasoning、Responses `stop`、`n>1`、JSON schema、多 swipe、B2、token 概率；`docs/memory-retrieval.md` 经 ST Chat Completions 带 `tools` 的检索请求在非 chat 面会 400；`/plan` 仍只走 chat；上下文/token 计数仍为 ST 估算，不等同网关计费 usage。
- **第三方配置与首次接入**：P0 仅支持空 Custom 配置或插件自有配置；已有第三方 Custom URL/key 的用户需自行清空后再接入非 chat；第三方直接切换留待 P1 评估，不默默覆盖或删除用户配置。
- **无自动重试与协议回退**：中继不重试上游；网关 429/5xx 后由 ST/用户自身策略重试；不自动切换 face。
- **曲线兼容性**：各适配器只承诺测试覆盖的字段/事件；上游/网关新增事件类型或字段默认忽略/拒绝，不在未核实前透传。
- **ST 版本**：本稿做 1.19.1 源码核对与既有 1.17.0 结论复用，未加载运行；不得写支持未实测版本。

## 7. 插件内部契约变更（待 docs PR）

以下变更属于插件内部 API/行为，需先改 `docs/api/api.md`（v0.4，现有 13 条路由，含 model-health 契约）并登记 `docs/api/api-changelog.md`：

1. 现有受保护 `GET /status` 增加可选 `relay` 字段（草案 `{ base_url, faces }`，形状待拍板）；`faces` 为服务端已验证适配器与中继可用性的交集，不返回网关 key、relay credential、绑定凭据或指纹。不新增 `/relay-info`；`/status.protocols` 维持现状。
2. 新增受保护的 `POST /relay-sync`：relay credential 唯一写路径；按 §4.3 校验绑定存在、settings `custom_url` 精确等于 pending target/active base、active `api_key_custom` 为空或插件自有后，走 pending 落盘、secret 后写并读回、清理所有其他插件条目并读回、更新 active 指纹、确认后激活内存映射的顺序；重复调用已一致则幂等，否则原子替换每绑定唯一活跃映射、旧 token 立即失效；并发按用户锁串行；响应不回显凭据；不匹配拒绝且不写；partial/失败撤销旧映射、保留 pending 供清理/重试，不激活新映射。
3. `POST /apply-model` 在非 chat 面仅做 prepare（验证中继已绑定、settings 可读、无自定义注入、`custom_prompt_post_processing` 未启用、前置态为空或插件自有；写 `relay_ownership.pending`，不写 `api_key_custom`，不校验当前 URL 等于目标）；第三方 URL/非插件 secret 条目直接拒绝；UI 持久化 URL 后统一调 `/relay-sync` 提交；chat 面仍由 `/apply-model` 写网关 key（并删除 relay 条目/撤销映射）；settings 不可读或中继未绑定成功时 fail-closed。
4. 绑定信封扩展单一 `relay_ownership` 记录（schema/字段名/历史上限待拍板）：`base_url/face`、`active`（relay credential SHA-256 指纹）、可选 `pending`（`target_base_url/face`、可选 `new_fingerprint`）、可选 `history`（历史 relay 指纹）；relay credential 不存明文；`custom_keys` 仍仅管理 chat 网关 key（raw 值、≤8）；`binding-store.js` 的 parse/serialize 与 `secrets-binding.js` 的归属清理、按指纹/条目 id 删除、写入读回校验、`refreshKey`、`retryCustomSync` 同步适配；用户自有值绝不触碰、不持久化。
5. `GET /status` 探活、Custom 同步与失效清理按 §4.3 的统一 `relay_ownership` + `custom_keys` 归属规则识别插件自有 Custom URL/值：非 chat 删除插件自有网关 key 与旧 relay 条目，先清 URL 再按归属删 secret 并读回确认 active 仅含当前 relay credential；保留用户第三方 URL/值不动；`/status.protocols` 维持现状。
6. 模型可选择条件：从“仅 `protocol_faces` 含 `chat`”改为“含 `protocol_faces` ∩ `status.relay.faces`（服务端已验证适配器 ∩ 中继可用）”；UI 不单独读取 `VERIFIED_FACES`；未落地/未验证面仍禁用；不改变“selectable ≠ connectable”。
7. 新增中继端点族（非 ST 插件路由，不挂 `/api/plugins`，不写入插件内部 API 路由表；在 README/DEPLOYMENT/设计稿说明）：`POST /<face>/v1/chat/completions`、`GET /<face>/v1/models`，仅 `127.0.0.1` 固定编译期端口；中继模型列表调用 `https://gateway.apercus.ai/api/plugin/me/models`，不新增数据面目录路径。
8. **Phase 0 硬边界修订（先于实现）**：`AGENTS.md` 除规则 3/4 外，「固定目标」「身份」「协议声明」及规则 4 信封字段表均需修订。建议替换要点（具体条文在 docs PR 定稿）：
   - 规则 3：relay credential 是仅本地回环使用的传输凭据，不是网关凭据、不能访问网关数据面、不是手填/共享/替代网关凭据方案；仅由服务端经 `/relay-sync` 写入 `api_key_custom`，不进入浏览器/日志/响应。
   - 规则 4：允许 `apercus_gateway` 信封扩展 `relay_ownership`（relay credential 仅存指纹，不存明文）；`custom_keys` 仍只管理 chat 网关 key；进入非 chat 时删除 ST `api_key_custom` 中插件自有网关 key 条目（信封保留网关 key 供切回 chat）；不持久化/不删除用户自有 secret；写入均 fail-closed。
   - 固定目标：数据面增加 `/v1/responses`、`/v1/messages`；仍只访问 `https://api.apercus.ai` / `https://gateway.apercus.ai` 两类编译期常量目标，请求方不可覆盖。
   - 身份：插件正常路由只从 `req.user.directories` 取身份；本地回环中继以 relay credential 解析到当前用户绑定；启动清理/轮换通过 ST users 模块逐用户按精确归属处理；不回落默认用户、不用共享凭据。
   - 协议声明：原生适配器落地前 anthropic/responses 保持禁用；`chat` 为既有可用面；`responses` 还需网关挂载并通过真实 ST 门控；不得把目录展示/状态 200 当作可连接。
   - 顺序：先提交并合入 `AGENTS.md` 修订，再提交本节 1–7 的插件内部契约 docs PR；两者都合入后才能进入实现。
9. 相关 README / DEPLOYMENT 边界文字（“原生适配未落地”、部署前置 requestProxy/privateAddressWhitelist/enableUserAccounts/ST 认证与 hostWhitelist/CSRF、固定端口与启动清理、relay credential 归属、secret_id 清理、responses 网关依赖、门控记录）在实现与验证完成后再更新，设计稿阶段不改。

网关侧无新增端点、字段、错误码或权限；但 `responses` 面启用依赖 Gateway 仓库实际挂载 `POST /v1/responses`，需跨仓库确认。

## 8. 分期实施与验证

### 阶段 0：确认、契约与部署前置

- 先提交 `AGENTS.md` 硬边界修订（§7.8，覆盖规则 3/4、固定目标、身份、协议声明、信封字段表），再提交插件内部契约 docs PR（§7 的 1–7 项）；两项合入后再进入实现。实现基于 `main`（`3518a12`）新开功能分支，不在旧 `84b41e2` 骨架上重复造连接层。
- 确认部署前置检查单（ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、私有地址白名单含 loopback、`enableUserAccounts`）；`requestProxy`/私有地址项不写配置探测代码，按 §6.2 作为人工检查与真实 ST 门控项。
- 与 Gateway 仓库核对 `POST /v1/responses` 是否已挂载并有目标模型；未挂载时阶段 1B 首个可交付面为 `anthropic`，responses 保持禁用并记录跨仓库依赖。
- **真实 ST 门控执行约定**：由用户/维护者在隔离 ST 实例执行（agent 不修改用户 ST 安装；仅当用户明确指定测试实例并授权时按授权执行）；结果记录到 `docs/three-protocol-send-st-gate.md`（文件名实现时定稿）；代码使用单一编译期常量 `VERIFIED_FACES`（初始为空），只有已记录通过的 face 才加入，未通过/未验证 face 在 UI 不可选。**门控启动方式**：在隔离门控分支/测试构建中临时把待测 face 放入 `VERIFIED_FACES` 以完成端到端验证（仅改编译期常量，不支持运行期参数/环境变量/请求覆盖，该临时值不得合入主分支）；门控通过并记录后，正式 PR 才把已通过 face 加入 `VERIFIED_FACES`。

### 阶段 1A：中继骨架、传输与归属引擎

- `server/relay/`：固定端口 HTTP 服务、启动归属清理/轮换、准入校验（先校验 credential 再读体）、relay credential 解析/绑定读取、固定上游 fetch、有界读取、`node:stream` 背压转发与 abort 传播、并发上限、错误映射、`init()` / `exit()` 生命周期。
- `relay_ownership` 单一记录与写入协议：`active`/`pending`/`history` 指纹状态机、`POST /relay-sync`、`GET /status` 的 `relay` 字段、启动/失效清理、按指纹/条目 id 删除、现有 `secrets-binding` / `binding-store` 归属/读回校验/`refreshKey` / `retryCustomSync` 适配；非 chat 自定义注入/后处理拒绝；离开 relay 目标撤销映射。
- 测试（`node:test`，无外部依赖/无真实网关）：
  - 准入矩阵：Host/Origin/Sec-Fetch/方法/路径/Content-Type/坏/过期 credential 先拒绝且不读体、体超限 413；
  - 上游 URL/路径/头必须为固定值，重定向拒绝，错误正文不回显，credential/key 不出现在响应/日志对象；不自动重试；客户端断开 abort 上游；并发上限、非流式响应上限；
  - 生命周期/归属：监听失败不换端口、不影响 chat 路由；启动清理/轮换按 §4.3 精确归属，先清 URL 再删插件条目并读回；bind 失败/旧标签页/预设恢复/多实例同机；exit 有界关闭；`GET /status` 的 `relay` 字段仅受认证访问且不含凭据；`refreshKey` / `retryCustomSync` 在 relay 模式下不覆盖 relay credential；
  - 前置态：空 Custom 配置/插件自有配置可进入；第三方 URL 或非插件 `api_key_custom` 条目被拒绝且不被修改/删除；`/apply-model` prepare 不要求 URL 等于目标、不写 secret；
  - `secret_id`：进入非 chat 删除插件网关 key 条目；每次 `/relay-sync` 后 `api_key_custom` 只剩当前 active relay credential（无 inactive 插件条目）；旧 `secret_id` 选中缺失/旧条目得到空/旧 relay 凭据并被 401；不出现历史网关 key 被选中路径；ST `deleteSecret` 复活行为被读回校验捕获并 fail-closed；
  - 崩溃窗口：写 URL 后、写 relay credential 前中断（`relay_ownership.pending`），以及写 secret 时失败/崩溃，bind 失败时清 URL 并删插件条目、bind 成功时服务端轮换/修复，旧网关 key 不发给非插件端口；
  - `/relay-sync` 重复调用幂等/轮换：已一致不重写 secret；新 token 激活后旧 token 立即 401；并发调用串行；任一失败撤销旧映射且不激活新映射；离开 relay 目标立即撤销映射；
  - 启动轮换：bind 成功且归属匹配时 `init()` 完成轮换，不依赖 UI 加载；轮换失败 fail-closed；`/apply-model` prepare 在 bind 失败、settings 不可读、后处理启用、凭据不匹配时拒绝非 chat，且不先写 `custom_url`。

### 阶段 1B：P0 适配器 + UI 接入 + 真实 ST 门控

- `anthropic` 适配器：文本消息、开头 system/developer、stream/non-stream、`max_tokens`、temperature/top_p/stop 校验、usage、终态映射（无 `stop_reason`/`pause_turn` fail-closed）；不支持字段固定 400。
- `responses` 适配器：无状态 chat ↔ responses 请求/响应/流式事件；强制不发送被禁会话字段与 `store:false`；校验非流式 200 failed/incomplete/错误体；仅当 Gateway `/v1/responses` 已挂载后参与门控。
- UI 设置接入：模型选择（`protocol_faces ∩ status.relay.faces`）、`/apply-model` prepare → `persistSettings()` → `/relay-sync` 提交流程、第三方配置阻止提示、清理/预设切换/`isNonGatewayCustomUrl` relay 分支、自定义注入与 `custom_prompt_post_processing` 拒绝、工具/memory/系统注入风险提示、非 chat B2 禁用；固定端口/凭据逻辑复用。
- 测试（`node:test` fixture/stub）：
  - 两适配器请求/响应翻译 fixture、usage 映射、终态状态机（含 Anthropic null stop_reason/pause_turn fail-closed）、SSE 分块边界（UTF-8 跨 chunk、CRLF、多 data 行、事件拆分、abort、错误事件、ping）；
  - 不支持字段 fail-closed（含 `top_k`/`seed`/`max_completion_tokens`）；`GET /<face>/v1/models` 按 face 过滤；UI 前置态（空/插件自有/第三方拒绝）、prepare/persist/`/relay-sync`/清理回滚集成、`secret_id` 旧条目、system 注入与 `custom_prompt_post_processing` 检查。
- **P0 真实 ST 门控（启用任一非 chat 面前必须通过）**：在隔离 ST 测试实例（实际可用版本，如 1.19.1；必要时另测 1.17.0；记录实际核对版本）对已挂载且有目标模型的 face 逐 face 验证：Custom 源到中继的 `GET /models` 连接检查、流式/非流式生成、停止/取消、**流中错误/断流在 ST 中的真实表现**、设置保存回滚、重启/服务端启动轮换/`/relay-sync` 幂等同步、离开中继撤销映射、`secret_id` 旧条目/非插件条目场景、默认作者注/世界书 system 注入的 400 行为、`custom_prompt_post_processing` 拒绝、`requestProxy`/私有地址过滤/认证/CSRF/hostWhitelist 前置。门控时用阶段 0 约定的临时门控构建/分支启用待测 face（仅编译期常量，不改运行期逻辑）；结果记录后逐 face 加入正式 `VERIFIED_FACES`；任一 face 未通过或网关未挂载则只有该 face 保持编译期关闭，不得只靠单元测试宣称可用。

### 阶段 2：P1 能力与文档收口

- 工具调用、图片 data URL、reasoning、`top_k`、`seed`、`response_format` 等逐项核实并加入能力矩阵/测试；每个 face 分别过同一清单的真实 ST 门控并逐 face 加入 `VERIFIED_FACES`。
- 更新 README / DEPLOYMENT 说明与部署前置（`AGENTS.md` 硬边界已在阶段 0 修订）；测试通过不等于生产验收；部署前置检查单与门控记录归档。

## 9. 最终拍板清单

### 已选定（架构与边界）

1. **架构**：D1——chat 直连网关；responses/anthropic 走固定回环中继；不选 D2（三面全中继）。
2. **多面优先级**：`chat > responses > anthropic`；后续可加手动选面，但不改 ST source；`responses` 需网关挂载。
3. **首期范围**：P0 纯文本 + 流式/非流式；工具、图片、reasoning、Responses `stop`、`n>1`、JSON schema、`top_k` 等 P1。
4. **前置态**：非 chat P0 只允许空 Custom 配置或插件自有配置；第三方配置提示用户清空，不覆盖/不删除。
5. **relay credential**：每用户绑定每进程轮换的不透明凭据；`/relay-sync` 唯一写路径；信封单一 `relay_ownership` 只存指纹（active/pending/history），不存明文；进入非 chat 删除 ST `api_key_custom` 中插件自有网关 key 与旧 relay 条目，处理 `secret_id` 历史条目风险；浏览器不接触。
6. **流中错误**：接受 ST 1.19.1 既有流式错误限制（中继做预提交门控 + 固定错误帧 + 真实 ST P0 门控）。
7. **端口**：单个编译期固定回环端口，bind 失败 fail-closed 不换端口；启动清理/轮换按精确归属处理；relay 模式先清 URL 再按归属删 secret 并读回校验；同机多实例仅一个可启用非 chat。
8. **状态字段**：`/status.protocols` 保持现有全 false 语义；能力发现走 `GET /status` 的 `relay` 字段，不新增 `/relay-info`；UI 使用 `status.relay.faces` 交集。
9. **部署前置**：ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、私有地址白名单含 loopback；不满足不得启用非 chat。
10. **合规前置**：Phase 0 必须先修订 `AGENTS.md` 规则 3/4 及固定目标/身份/协议声明/信封字段表，再进入实现；`responses` 依赖网关挂载确认。
11. **已知行为**：ST 默认作者注/世界书 system 注入在非 chat P0 会 400，UI 警告并纳入门控；memory 检索/工具在 P0 不可用；`custom_prompt_post_processing` 非 NONE 拒绝。

### 待拍板（实现前/契约 PR 定稿）

- 固定回环端口号（草案 `17861`）。
- `relay_ownership` 精确 schema、字段名、`history` 上限与迁移格式。
- `GET /status` 的 `relay` 字段精确形状与错误/失败表示。
- `relay_*` 错误码命名与固定文案（§5 表为草案）。
- `VERIFIED_FACES` 常量/文件位置与门控记录文件名（草案 `docs/three-protocol-send-st-gate.md`）。
- 是否在 P1 支持第三方 Custom 配置直接切入（P0 明确不支持）。
