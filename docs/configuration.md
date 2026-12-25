# 配置

## 工作方式

```
客户端请求 → 排队取并发名额 → 确认 ticket 可用（必要时登录）→ 经 WebVPN 转发 → 响应
```

* **登录以校验为准**：网关用读到的 ticket 请求一次 `/v1/models`，到达校内平台才算登录成功。WebVPN 也会给未登录的访客下发 ticket cookie，仅凭 cookie 是否存在判断不了登录状态。
* **出错时给客户端真实的 HTTP 状态码**：ticket 的确认发生在网关作出任何响应之前，登录失败时流式请求收到的同样是普通的 401/503 JSON，客户端能直接看到原因。
* **流式回复在生成结束后到达**：上游按非流式请求，回复连同思考过程一次性到达；等待期间每 2 秒发一条 keepalive。推理并发默认为 1。
* **排队与重试**：429 优先按 `Retry-After` 等待，其余情况指数退避；客户端断开时立即取消上游请求，释放并发名额。
* **超时**：上游连接超时 15 秒，空闲超时 15 分钟。

> [!NOTE]
> 普通 `hfut-ai4s login` 可能半秒就返回：登录浏览器的独立 profile 保留着 WebVPN 会话，ticket 仍有效时重新登录是静默的。要强制走一遍完整登录，用 `hfut-ai4s login --fresh`。

## 数据目录

默认位置：Windows `%LOCALAPPDATA%\hfut-ai4s-gateway`，macOS `~/Library/Application Support/hfut-ai4s-gateway`，Linux `~/.local/share/hfut-ai4s-gateway`。

| 文件 | 内容 |
| :--- | :--- |
| `webvpn-ticket.txt` | WebVPN ticket |
| `admin-token.txt` | 管理接口的 token |
| `browser-profile/` | 登录浏览器的独立 profile，保留 WebVPN 会话 |
| `gateway.log` | 运行日志：只有请求路径、状态和耗时 |

整个目录就是你的登录态，请留在本机。改名前的数据目录 `hfut-ai-gateway` 会在新版本第一次成功启动时整体迁移过来。

## 登录自启

`hfut-ai4s autostart on` 在「启动」文件夹里放一个快捷方式，以当前用户身份在登录 Windows 后静默启动网关，无需管理员权限。

> [!IMPORTANT]
> 请保持这种方式。Windows 服务运行在独立的会话里，登录浏览器的窗口用户看不到。

自启只负责启动网关；ticket 过期时由第一个请求触发登录。仅支持 Windows。

## 上游地址

```
https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a013d2746126022a5bc7fec802/v1
```

路径中的 token 解码后就是校内直连地址 `172.31.243.207`，仅限校园网内使用。

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HFUT_AI_HOST` | `127.0.0.1` | 监听地址；非回环地址时开启局域网访问 |
| `HFUT_AI_CLIENT_KEY` | 空 | 局域网设备的网关 key，至少 16 个字符；监听非回环地址时必填 |
| `HFUT_AI_DOH_URL` | `https://223.5.5.5/resolve` | 系统 DNS 返回 FakeIP 时使用的 DoH 地址；设为空字符串关闭 |
| `HFUT_AI_PORT` | `8787` | 本地监听端口 |
| `HFUT_AI_DATA_DIR` | 系统用户数据目录 | 数据目录 |
| `HFUT_AI_WEBVPN_BASE` | 上述 WebVPN `/v1` 地址 | 上游地址 |
| `HFUT_AI_LOGIN_URL` | `https://webvpn.hfut.edu.cn/login?cas_login=true` | 登录页 |
| `HFUT_AI_COOKIE_FILE` | `<数据目录>/webvpn-ticket.txt` | ticket 文件 |
| `HFUT_AI_COOKIE_NAME` | `wengine_vpn_ticketwebvpn_hfut_edu_cn` | WebVPN ticket 的 cookie 名 |
| `HFUT_AI_BROWSER_PROFILE` | `<数据目录>/browser-profile` | 登录浏览器 profile |
| `HFUT_AI_BROWSER` | 自动检测 | Chromium 内核浏览器的可执行文件，默认找 Chrome 或 Edge |
| `HFUT_AI_CDP_PORT` | `0` | 浏览器调试端口，`0` 表示每次登录自动选一个空闲端口 |
| `HFUT_AI_LOGIN_TIMEOUT_MS` | `180000` | 登录等待时间 |
| `HFUT_AI_LOGIN_COOLDOWN_MS` | `30000` | 登录失败后的冷却时间 |
| `HFUT_AI_MAX_CONCURRENCY` | `1` | 推理并发数，上限 8 |
| `HFUT_AI_429_RETRIES` | `3` | 429 重试次数 |
| `HFUT_AI_503_RETRIES` | `2` | 503、504 和网络错误的重试次数 |
| `HFUT_AI_RETRY_BASE_MS` | `1000` | 重试基础间隔 |
| `HFUT_AI_RETRY_MAX_MS` | `10000` | 单次重试最大间隔 |
| `HFUT_AI_CONNECT_TIMEOUT_MS` | `15000` | 上游连接超时 |
| `HFUT_AI_ADMIN_TOKEN` | 自动生成 | 管理 token，优先于文件 |
| `HFUT_AI_LOG` | `1` | 设为 `0` 关闭请求日志 |
| `HFUT_AI_LOG_FILE` | `<数据目录>/gateway.log` | 日志文件 |

`HFUT_AI_MODE` 与 `HFUT_AI_DIRECT_BASE` 已移除，设置后会被忽略并在启动时提示。

## 管理接口

日常用 `hfut-ai4s status` 和 `hfut-ai4s login` 即可。下面的接口留给脚本，除 `/health` 外都需要请求头 `x-admin-token: <数据目录 admin-token.txt 的内容>`。

| 方法 | 路径 | 作用 |
| :--- | :--- | :--- |
| GET | `/health` | 健康状态与版本，只读本地状态 |
| GET | `/admin/status` | ticket 是否存在、队列、登录状态与冷却剩余时间、最近错误 |
| GET | `/admin/status?validate=1` | 同上，并额外校验当前 ticket 是否仍被 WebVPN 接受，结果在 `ticketValid` |
| POST | `/admin/invalidate` | 清除 ticket；body 为 `{"login":true}` 时同时打开浏览器登录 |
| POST | `/admin/login` | 立即打开浏览器完成 WebVPN 登录并等待 ticket，跳过冷却；body 为 `{"fresh":true}` 时先清空登录浏览器的 profile |
| POST | `/admin/shutdown` | 停止网关进程，`hfut-ai4s stop` 用的就是它 |
| POST | `/admin/cookie` | 手工写入 ticket，body 为 `{"cookie":"wengine_vpn_ticket...=..."}` |

手动重新登录：

```powershell
$token = Get-Content "$env:LOCALAPPDATA\hfut-ai4s-gateway\admin-token.txt"
$headers = @{ 'x-admin-token' = $token }
Invoke-RestMethod -Uri 'http://127.0.0.1:8787/admin/login' -Method Post -Headers $headers | ConvertTo-Json -Depth 5
```

手工写入 ticket（请勿把 ticket 发到聊天或公开渠道）：

```powershell
$cookie = Read-Host 'Paste Cookie header value'
Invoke-RestMethod -Uri 'http://127.0.0.1:8787/admin/cookie' -Method Post `
  -Headers @{ 'x-admin-token' = $token } -ContentType 'application/json' `
  -Body (@{ cookie = $cookie } | ConvertTo-Json) | ConvertTo-Json -Depth 5
```

## 限制

* `/v1/chat/completions` 是主要支持接口；`/v1/responses` 只做缓冲式透传，平台对其流事件支持并不完整
* 协议支持以 OpenAI Chat Completions 为主；Anthropic Messages 只透传，Gemini 原生协议暂无接入方式
* 登录需要有人在浏览器里完成统一认证；本网关没有保存密码或识别验证码的无人值守续期
* 学校调整 WebVPN 地址、ticket 名称或登录页时，需要相应调整配置或代码
