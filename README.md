# hfut-ai4s-gateway

在校外经 WebVPN 使用合工大校内 AI4S 科研一体化平台的本地 OpenAI 兼容网关。

## 安装

需要 [Node.js](https://nodejs.org) 24 或更高版本，以及 Chrome 或 Edge。

### 从源码直接运行（推荐）

```shell
git clone https://github.com/Whisperlyric/hfut-ai4s-gateway.git
cd hfut-ai4s-gateway
node bin/hfut-ai4s-gateway.js start
```

源码检出不需要 `npm install`：Node 24 直接运行 TypeScript。Windows 也可以双击 `start.cmd`。源码里没有全局 `hfut-ai4s` 命令；需要时把命令写成 `node bin/hfut-ai4s-gateway.js <命令>`，或按[从源码运行](docs/development.md)执行 `npm link`。

### 从 Release 安装

```shell
npm install -g https://github.com/Whisperlyric/hfut-ai4s-gateway/releases/latest/download/hfut-ai4s-gateway.tgz
```

Release 里的 tgz 已带编译好的 `dist/`，安装时不需要 TypeScript，也不需要 git。

`npm install -g github:...` 在 npm 11.21 的全局安装下会因为 prepare 找不到 tsc 而失败，暂时不要使用；npm registry 也尚未发布。

## 快速开始

从 Release 安装后：

```
hfut-ai4s start
```

从源码直接运行时：

```
node bin/hfut-ai4s-gateway.js start
```

首次运行会打开浏览器，在里面完成统一认证。之后在任意 OpenAI 兼容客户端里这样填：

```
Base URL   http://127.0.0.1:8787/v1
API Key    在校内 AI 平台「API 密钥」页面创建的 Key
模型       Qwen3.8-Flash / DeepSeek-V4.1-Flash / GLM-5.3 / GLM-5.3-Flash
```

> [!NOTE]
> 登录由你在浏览器里完成，网关只管理 WebVPN ticket。ticket 有效期内重新登录无需人工；在服务端失效后需要再登录一次。

> [!IMPORTANT]
> 默认只监听 `127.0.0.1`，面向单用户。需要手机等局域网设备访问时，见[配置](docs/configuration.md)里的「局域网访问」。

浏览器打开 `http://127.0.0.1:8787/` 或执行 `hfut-ai4s panel` 可以查看状态页。

### DSH

把 [`dsh-provider.example.yml`](dsh-provider.example.yml) 的内容并入桌面版 profile 的 `llm-pi-ai.config.providers` 下，Key 放进环境变量 `HFUT_API_KEY`。

### Codex

经 CC Switch 的本地代理接入：Codex 到 CC Switch 走 Responses，CC Switch 到网关走 Chat Completions。步骤见 [CC Switch 接入](cc-switch/README.md)。

### 其他客户端

Cherry Studio、ChatBox、Cline、Roo Code、Continue 等选择 OpenAI 兼容接口，按上面的 Base URL 填写。各客户端的取值与支持情况见[客户端接入](docs/clients.md)。

## 命令行

```
hfut-ai4s start             后台启动网关；ticket 缺失或过期时打开浏览器登录
hfut-ai4s status            版本、PID、ticket 是否有效、队列、请求统计、最近错误
hfut-ai4s panel             在浏览器里打开状态页
hfut-ai4s stop              停止后台网关
hfut-ai4s restart           重启
hfut-ai4s login             打开浏览器重新登录 WebVPN
hfut-ai4s login --fresh     清空登录浏览器的 profile 后重新登录
hfut-ai4s logout            清除 WebVPN ticket 和登录浏览器的 profile
hfut-ai4s autostart on      登录系统后自动在后台启动（Windows、macOS、Linux）
hfut-ai4s autostart off     取消登录自启
hfut-ai4s menu              按键菜单，start.cmd 用的就是它
```

源码目录里的 `start.cmd` 与 `stop.cmd` 可以直接双击。

## REST API

接口与 OpenAI Chat Completions 一致：

```shell
curl http://127.0.0.1:8787/v1/chat/completions -H "Authorization: Bearer $HFUT_API_KEY" -H "Content-Type: application/json" -d '{
  "model": "DeepSeek-V4.1-Flash",
  "messages": [{ "role": "user", "content": "为什么天空是蓝色的？" }],
  "stream": false
}'
```

查看可用模型：

```shell
curl http://127.0.0.1:8787/v1/models -H "Authorization: Bearer $HFUT_API_KEY"
```

平台不可达或还没登录时，模型列表会退回上一次成功的列表或内置的四款模型，响应头 `X-Gateway-Cached: models` 标明这不是实时列表。

健康检查只读本地状态：

```shell
curl http://127.0.0.1:8787/health
```

Windows PowerShell 里请用 `curl.exe`，并先把 Key 放进 `$env:HFUT_API_KEY`。全部接口见[配置](docs/configuration.md)。

## 常见问题

### 回复为什么不逐字出现？

网关对上游坚持非流式请求，拿到完整回复后再按 SSE 发回客户端；等待期间每 2 秒发一条 keepalive。这样能先确认 ticket、在出错时返回普通 HTTP 状态码，并为 429/503 重试留出空间，代价是流式体验较慢。细节见[配置](docs/configuration.md#工作方式)。

### 为什么不内置 HTTPS，也不推荐直接用 Caddy 反代？

局域网模式是明文 HTTP，平台 API Key 和网关 key 都会经过局域网，只适合可信网络。需要加密时，推荐把网关绑定到本机 Tailscale IP，由 WireGuard 加密，网关 key 和 `/admin` 的本机限制仍然生效。

Caddy 从本机反代进来时，网关会把它当成本机请求；只把 Host 改成 `127.0.0.1:8787` 会让局域网设备绕过网关 key 和 `/admin` 的来源限制。当前版本没有内置反向代理信任支持；必须用时，需要让 Caddy 自己完成认证并屏蔽 `/admin`。完整说明见[配置](docs/configuration.md#局域网访问)。

## 文档

- [客户端接入](docs/clients.md)
- [CC Switch 接入](cc-switch/README.md)
- [配置：工作方式、局域网访问、环境变量与管理接口](docs/configuration.md)
- [从源码构建](docs/development.md)
- [参与贡献](CONTRIBUTING.md)

## 许可

[MIT + NO CLAUDE](LICENSE)
