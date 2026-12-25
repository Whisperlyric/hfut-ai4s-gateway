# CC Switch 接入

[CC Switch](https://ccswitch.io) 是供应商配置管理器：它替各个 App 保存供应商配置，并在 Codex 与供应商之间转换协议。

## 准备

* 网关已就绪：`hfut-ai4s start`，客户端 Base URL 为 `http://127.0.0.1:8787/v1`
* 已在平台「API 密钥」页面创建 API Key

## Codex

两段协议各不相同：

```
Codex ──Responses──▶ CC Switch 本地代理 ──Chat Completions──▶ 网关
```

Codex 原生只说 OpenAI Responses API，网关提供的是 Chat Completions，由 CC Switch 的本地代理在两者之间转换。已实测：Codex 桌面应用经这条路径使用 `DeepSeek-V4.1-Flash`。

1. 切到 **Codex** App，点右上角加号新增供应商
2. **API Key** 填平台 Key，**API 请求地址** 填 `http://127.0.0.1:8787/v1`
3. 打开**「需要本地路由映射」**，CC Switch 由此改用 Chat Completions 请求网关
4. 在模型映射表里添加四款模型：`Qwen3.8-Flash`、`DeepSeek-V4.1-Flash`、`GLM-5.3`、`GLM-5.3-Flash`
5. 保存并启用，再让 CC Switch 接管 Codex：接管后 Codex 配置里的 `openai_base_url` 指向 CC Switch 的本地代理（默认 `http://127.0.0.1:15721/v1`）
6. 改过模型映射表后重启 Codex

> [!NOTE]
> `wire_api = "chat"` 是让 Codex 自己改说 Chat 的旧写法。Codex CLI 0.177.4 加载配置时就会报错，CC Switch 也因此移除了这个选项，写进 Codex 配置的 `wire_api` 只会是 `responses`。

## DeepSeek Harness（DSH）

CC Switch 的 DSH App 里各字段的取值与 [`dsh-settings.example.json`](dsh-settings.example.json) 一致：

| 字段 | 取值 | 说明 |
| :--- | :--- | :--- |
| `displayName`、`name` | `HFUT-AI4S-gateway` | 显示名称，可以改 |
| `apiKeyEnv` | `HFUT_API_KEY` | 存放平台 API Key 的环境变量名 |
| `api` | `openai-completions` | 使用 OpenAI Chat 协议 |
| `baseURL` | `http://127.0.0.1:8787/v1` | 网关地址 |
| `models` | 上面四款模型 | 以 `GET /v1/models` 为准 |

直接改 DSH 配置的写法见[客户端接入](../docs/clients.md#dsh)。CC Switch 的版本可能调整配置结构，界面里按上表逐项填写即可。

## 其他 App

* 走 OpenAI Chat 协议的 App（如 OpenCode）：供应商地址填网关即可
* Claude Code、Claude Desktop：透传兼容，可用性尚未实测
* Gemini CLI：平台没有 Gemini 协议的接口，暂无接入方式

后两者的原因见[客户端接入](../docs/clients.md#claude-与-gemini)。
