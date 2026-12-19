# qwenwork-codex-proxy

把**千问办公（QwenWork）账号**包装成一个 OpenAI 兼容的 API Key 端点，让 Codex CLI（通过 cc-switch）直接用千问办公的模型。

内部复用 `dsh-qwenwork-connect` 的 core 协议层：设备流/PAT 登录、T1→T2 会话令牌签发与轮换、`chat-modes-v2` 动态模型目录、四协议驱动（Anthropic Messages / OpenAI Chat / OpenAI Responses / Gemini）、SSE 流解析。本程序只负责 **Codex 侧的 HTTP 适配**：OpenAI Responses ⇄ 统一 Driver 消息 ⇄ 上游协议。

## 安装

```powershell
git clone https://github.com/liusy-vivian/qwenwork-codex-proxy.git
cd qwenwork-codex-proxy
npm install        # 装 dsh-qwenwork-connect（协议层依赖）
```

需要 Node.js 24.22.3 及以上。若本机已经装了 DSH 的 `dsh-qwenwork-connect` 插件，代理会自动找到它，可以跳过 `npm install`；也可以用 `QW_CORE` 手动指定 `dist/core/index.js`。

## 一键启动

双击 `start.bat` 即可：

- 没登录 → 自动走浏览器授权登录，登录完接着起服务
- 已登录 → 后台拉起代理，窗口可以直接关掉，代理继续跑
- 已经在跑 → 直接打印 Base URL 和 API Key

| 命令 | 作用 |
|---|---|
| `start.bat` | 后台启动（默认） |
| `start.bat -Foreground` | 前台运行，看得到日志，Ctrl+C 结束 |
| `start.bat -NoLogin` | 没登录也不自动登录 |
| `start.bat -Port 8788` | 换端口 |
| `start.bat -Site intl` | 用国际版账号 |
| `stop.bat` | 停掉后台代理（读 `.proxy.pid`） |

后台模式的日志在 `logs/proxy.err.log`，PID 记在 `.proxy.pid`，api key和服务端口也在`.proxy.pid`。

## 手动启动

```powershell
cd qwenwork-codex-proxy
node server.mjs login          # 浏览器授权登录（国内版 cn；国际版加 --site intl）
node server.mjs models         # 看目录里有哪些模型、什么协议
node server.mjs                # 启动代理，默认 http://127.0.0.1:8787/v1
```

无头环境可用 PAT：`node server.mjs login --pat <个人访问令牌>`。

登录凭据写到 `~/.dsh/qwenwork-desktop.json`（cn）/ `~/.dsh/qwenwork-global.json`（intl），与 DSH 面板的登录互相独立。

## 在 cc-switch 里加一个 Codex 供应商

| 字段 | 值 |
|---|---|
| 名称 | QwenWork |
| Base URL | `http://127.0.0.1:8787/v1` |
| API Key | `sk-qwenwork-local`（= `QW_PROXY_KEY`，可自行修改） |
| 模型 | `node server.mjs models` 里列出的模型 ID |
| 协议格式 | OpenAI Responses |

等价于 cc-switch 写入的 `~/.codex/config.toml` + `~/.codex/auth.json`：

```toml
model = "qwen3-max"
model_provider = "custom"

[model_providers.custom]
name = "QwenWork"
base_url = "http://127.0.0.1:8787/v1"
wire_api = "responses"
requires_openai_auth = true
```

```json
{ "OPENAI_API_KEY": "sk-qwenwork-local" }
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/responses` | OpenAI Responses API（流式 SSE / 非流式 JSON） |
| POST | `/v1/chat/completions` | OpenAI Chat Completions（流式 / 非流式） |
| GET | `/v1/models` | 千问办公目录里的模型列表 |
| GET | `/health` | 登录状态与模型数（免鉴权） |

鉴权：`Authorization: Bearer <QW_PROXY_KEY>` 或 `x-api-key`。

## 配置

环境变量优先，其次是脚本同目录的 `config.json`（示例见 `config.example.json`）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `QW_PROXY_KEY` | `sk-qwenwork-local` | 客户端要带的 API Key |
| `QW_HOST` / `QW_PORT` | `127.0.0.1` / `8787` | 监听地址 |
| `QW_SITE` | `cn` | `cn` 或 `intl` |
| `QW_DEFAULT_MODEL` | 空 | 请求的模型不在目录里时回退到它 |
| `QW_MODEL_MAP` | `{}` | JSON 映射，把 codex 侧模型名映射到千问模型 ID |
| `QW_FORCE_PROTOCOL` | 空 | 强制协议（一般不需要，按目录 `format` 走） |
| `QW_MAX_OUTPUT_TOKENS` | 空 | 覆盖最大输出 token |
| `QW_CREDENTIAL_FILE` | `~/.dsh/qwenwork-desktop.json` | 凭据文件 |
| `QW_CORE` | 自动探测 | `dsh-qwenwork-connect` 的 `dist/core/index.js` 路径 |
| `QW_LOG` | `0` | `1` 打印调试日志 |

## 工作原理

1. 收到 Codex 的 `/v1/responses` 请求 → 校验本地 API Key
2. `SiteRuntime` 用 T1（账号令牌）向 `POST {gateway}/api/desktop-sessions` 签发 T2（MaaS 会话令牌），按会话缓存、到 `ttl/2` 自动轮换、401 定向重签
3. `chat-modes-v2` 目录给出该模型的 `format`，`SiteRuntime.openModelStream` 用对应驱动编码请求并解析 SSE
4. 代理把统一的 `text-delta / reasoning-delta / tool-call-delta / usage / finish` 事件重新编码成 Responses 事件流（`response.output_text.delta`、`response.function_call_arguments.delta`、`response.completed` …）
5. 推理条目的 `encrypted_content` 会挂回 `reasoning` 输出项，Codex 下一轮原样回传，代理再放进 `replayState` 交给驱动回放

## 已知限制

- Codex 的 `custom`（freeform）工具（如 freeform `apply_patch`）会被忽略，只透传 `function` 工具
- 图片只对目录里标 `VL` 的模型有效，且走 base64 data URL
- 千问办公的推理档位是 `none/minimal/low/medium/high/xhigh/max`，Codex 传来的档位不在模型支持列表里时会回落到模型默认档
- 代理是本地明文 HTTP，只监听 `127.0.0.1`；不要把端口暴露到公网

## 自检

```powershell
node selftest.mjs   # 解析与流式编码的离线自检
```

## 依赖与致谢

- [`dsh-qwenwork-connect`](https://www.npmjs.com/package/dsh-qwenwork-connect)（MIT）——千问办公的登录、T1→T2 令牌、模型目录与四协议驱动全部来自它的 `core` 导出，本仓库只写 Codex 侧的 HTTP 适配层
- [Codex CLI](https://github.com/openai/codex) / [cc-switch](https://github.com/farion1231/cc-switch) —— 本项目只是给它们提供一个 OpenAI 兼容端点

## 安全

- 代理默认只监听 `127.0.0.1`，明文 HTTP，**不要**把端口暴露到公网
- `config.json`、`~/.dsh/qwenwork-*.json` 凭据、`logs/`、`.proxy.pid` 都已在 `.gitignore` 里，**不要**提交任何令牌或 API Key
- 本地 API Key（`QW_PROXY_KEY`）只是本机访问控制，不是千问办公的凭据；建议改成随机串

## 免责声明

本项目是社区独立作品，**与千问办公 / 阿里巴巴 / OpenAI / DeepSeek 官方无关**，也没有得到任何官方认可或授权。它通过第三方包使用千问办公桌面客户端的公开接口与 client_id，是否可以使用、是否符合你所签署的服务条款与组织的数据合规要求，由使用者自行判断并承担。

## License

[MIT](./LICENSE)
