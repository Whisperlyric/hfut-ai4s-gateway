# 客户端接入

网关提供与 OpenAI Chat Completions 一致的接口：

```
Base URL   http://127.0.0.1:8787/v1
API Key    在校内 AI 平台「API 密钥」页面创建的 Key
模型       Qwen3.8-Flash / DeepSeek-V4.1-Flash / GLM-5.3 / GLM-5.3-Flash
```

API Key 由客户端随请求传入，网关原样转发给平台。Base URL 末尾无需追加 `/chat/completions`。

## 支持情况

| 客户端 | 协议 | 状态 |
| :--- | :--- | :--- |
| DSH | OpenAI Chat | 已实测 |
| Codex，经 CC Switch | Codex 到 CC Switch 走 Responses，CC Switch 到网关走 OpenAI Chat | 已实测 |
| Cherry Studio、ChatBox、Cline、Roo Code、Continue、OpenCode 等 | OpenAI Chat | 支持 |
| Claude Code、Claude Desktop | Anthropic Messages | 透传兼容，可用性未实测 |
| Codex，直接修改 `config.toml` | OpenAI Responses | 暂无可用方式，见下 |
| Gemini CLI | Google Gemini | 暂无可用方式，见下 |

## DSH

把下面这段并入桌面版 profile（`~/.dsh/profiles/desktop/cordis.patch.yml`）的 `llm-pi-ai.config.providers` 下，Key 放进环境变量 `HFUT_API_KEY`。内容与 [`dsh-provider.example.yml`](../dsh-provider.example.yml) 相同：

```yaml
# Add this provider under llm-pi-ai.config.providers in the DSH desktop profile.
# The local gateway must be running at http://127.0.0.1:8787.
hfut-local:
  displayName: HFUT-AI4S-gateway
  apiKeyEnv: HFUT_API_KEY
  api: openai-completions
  baseURL: http://127.0.0.1:8787/v1
  models:
    - id: Qwen3.8-Flash
      name: Qwen3.8-Flash
      input: [text, image]
    - id: DeepSeek-V4.1-Flash
      name: DeepSeek-V4.1-Flash
      input: [text, image]
    - id: GLM-5.3
      name: GLM-5.3
      input: [text, image]
    - id: GLM-5.3-Flash
      name: GLM-5.3-Flash
      input: [text, image]
```

## Codex

经 CC Switch 的本地代理接入。两段协议各不相同：

```
Codex ──Responses──▶ CC Switch 本地代理 ──Chat Completions──▶ 网关
```

Codex 原生只说 OpenAI Responses API。在 CC Switch 里打开「需要本地路由映射」后，它的本地代理把请求转换成 Chat Completions 再发给网关。步骤见 [CC Switch 接入](../cc-switch/README.md)。已实测 Codex 桌面应用经这条路径使用 `DeepSeek-V4.1-Flash`。

> [!NOTE]
> `wire_api = "chat"` 是让 Codex 自己改说 Chat 的旧写法：Codex CLI 0.177.4 加载配置时就会报错，CC Switch 也因此移除了这个选项。绕开 CC Switch、直接在 `~/.codex/config.toml` 里给网关配自定义 provider 时只能走 Responses，而平台对 `/v1/responses` 的流式支持并不完整。

## 通用 OpenAI 客户端

Cherry Studio、ChatBox、NextChat 等：

* 提供商类型选 `OpenAI` 或 OpenAI 兼容
* API 地址填 `http://127.0.0.1:8787/v1`
* API 密钥填平台 Key
* 模型 ID 用上面四款之一

VS Code 插件（Cline、Roo Code、Continue）：API Provider 选 `OpenAI Compatible`，Base URL 同上。

## 局域网设备

默认只有本机能访问。让同一局域网里的手机、平板使用，需要先按[配置](configuration.md)开启局域网监听并设置 `HFUT_AI_CLIENT_KEY`，然后在设备上填：

```
Base URL   http://<运行网关的电脑的局域网 IP>:8787/v1
API Key    平台 API Key
```

* 能自定义请求头的客户端，把网关 key 放在 `x-gateway-key`，平台 Key 正常放在 `Authorization`。
* 只有单个 key 栏位的客户端，把 `HFUT_AI_CLIENT_KEY` 设成平台 API Key 并把这个 Key 填进客户端；网关不保存这个 Key，只校验后原样转发。
* `/admin/*` 只在本机可用；状态页 `http://<局域网 IP>:8787/` 会要求输入网关 key。

> [!WARNING]
> 上面是明文 HTTP；平台 API Key（单 key 栏位时还包括网关 key）会经过局域网。只应在可信网络内使用；需要加密时见[配置](configuration.md)中的「局域网访问」。

## Claude 与 Gemini

2026 年 12 月对校方平台接口清单的核实结果：

* 清单里有 Anthropic 格式的 `POST /v1/messages` 和 `POST /v1/messages/count_tokens`，网关会原样转发
* 清单共 904 条路径，其中没有 Gemini 的 `/v1beta/*` 路由
* `POST /v1/responses` 是正式路由，流式事件缺少完成事件

### Claude Code

网关原样转发 Anthropic 格式请求，整段 SSE 要等上游结束后一次到达，可用性尚未实测。想试的话把 Claude Code 指向网关，它发送的 `x-api-key` 等请求头会被转发：

```powershell
$env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:8787'
$env:ANTHROPIC_API_KEY  = '<平台 API Key>'
```

### Gemini CLI

平台没有 Gemini 协议的接口。若所用版本支持 OpenAI 兼容端点，可按 OpenAI Chat 方式接入（未验证）。
