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
* **模型列表不等待登录**：`GET /v1/models` 不会触发登录；拿不到平台的列表时返回上一次成功的列表或内置的四款模型，并用响应头 `X-Gateway-Cached: models` 标明。
* **FakeIP DNS 回退**：系统 DNS 只返回 `198.18.0.0/15` 或 `28.0.0.0/8` 这类代理假地址时，网关改用 DoH 解析上游域名；其余情况继续用系统 DNS。

> [!NOTE]
> 普通 `hfut-ai4s login` 可能半秒就返回：登录浏览器的独立 profile 保留着 WebVPN 会话，ticket 仍有效时重新登录是静默的。要强制走一遍完整登录，用 `hfut-ai4s login --fresh`。要只清掉 ticket 和浏览器 profile、不发起登录，用 `hfut-ai4s logout`。

## 数据目录

默认位置：Windows `%LOCALAPPDATA%\hfut-ai4s-gateway`，macOS `~/Library/Application Support/hfut-ai4s-gateway`，Linux `~/.local/share/hfut-ai4s-gateway`。

| 文件 | 内容 |
| :--- | :--- |
| `webvpn-ticket.txt` | WebVPN ticket |
| `admin-token.txt` | 管理接口的 token |
| `browser-profile/` | 登录浏览器的完整 profile，保留 WebVPN/CAS 会话；用 `hfut-ai4s logout` 清除 |
| `gateway.log` | 运行日志：只有请求路径、状态和耗时 |
| `models-cache.json` | 上一次成功获取的 `/v1/models` 列表 |

整个目录就是你的登录态，请留在本机。`browser-profile/` 里的内容尤其敏感：它包含 WebVPN 和 CAS 的会话 cookie，也可能包含浏览器保存的凭据；不要再备份或同步这个目录。Linux 上浏览器对这些 cookie 的加密取决于系统 keyring，没有 keyring 时会退化为弱保护。不再使用时执行 `hfut-ai4s logout`。改名前的数据目录 `hfut-ai-gateway` 会在新版本第一次成功启动时整体迁移过来。

## 局域网访问

默认只监听 `127.0.0.1`，只有本机能用。手机等局域网设备需要网关监听局域网地址。**这是明文 HTTP**：平台 API Key、网关 key 和状态页里输入的 key 都会明文经过局域网，只适合可信网络。只在可信局域网内这样开启：

```powershell
$env:HFUT_AI_HOST = '0.0.0.0'
$env:HFUT_AI_CLIENT_KEY = '<至少 16 个字符的网关 key>'
hfut-ai4s restart
```

* 监听非回环地址时 `HFUT_AI_CLIENT_KEY` 必填，少于 16 个字符网关会拒绝启动。
* 局域网设备的 `/v1/*` 和 `/panel/status` 必须带网关 key；`/admin/*` 永远只在本机可用，带管理 token 也会得到 403。
* key 可以放在 `x-gateway-key` 请求头，与平台 API Key 分开；只有单个 key 栏位的客户端也可以把它放在 `Authorization: Bearer` 里，但 Bearer 会原样转发给平台，因此这时要把网关 key 设成与平台 API Key 相同。此时经过网络的是平台 Key 本身，只应在可信网络或加密通道里这样用。
* 本机（回环地址，或本机自己的网卡地址）访问仍然免 key，并保留 Host 必须指向本机的检查。
* 启动时会打印本机和局域网设备使用的 Base URL。手机客户端填 `http://<电脑的局域网 IP>:8787/v1`。状态页在 `http://<电脑的局域网 IP>:8787/`，首次会要求输入网关 key，只保存在当前标签页。

### 需要加密时

推荐通过 Tailscale 把网关绑定到本机的 Tailscale IP，流量由 WireGuard 加密；网关 key 仍会校验，`/admin/*` 仍只在本机可用：

```powershell
$env:HFUT_AI_HOST = '<本机 Tailscale IP，例如 100.64.0.10>'
$env:HFUT_AI_CLIENT_KEY = '<至少 16 个字符的网关 key>'
hfut-ai4s restart
```

不建议用 Caddy 反向代理来直接“加一层 HTTPS”。Caddy 从本机连进来时网关看到的来源是 `127.0.0.1`，会按本机请求处理；把 Host 改成 `127.0.0.1:8787` 虽然能通过 Host 检查，但会让局域网设备跳过 `HFUT_AI_CLIENT_KEY`，`/admin/*` 也失去来源限制。当前版本没有内置反向代理信任支持；必须用时，应由 Caddy 自己完成认证并屏蔽 `/admin`。

## 登录自启

`hfut-ai4s autostart on` 让网关在登录系统后静默启动，无需管理员权限：

| 平台 | 位置 | 说明 |
| :--- | :--- | :--- |
| Windows | 「启动」文件夹里的快捷方式 | 通过 `scripts/start-hidden.ps1` 无窗口启动 |
| macOS | `~/Library/LaunchAgents/io.github.whisperlyric.hfut-ai4s-gateway.plist` | 用 `launchctl bootstrap` 载入当前用户 |
| Linux | `~/.config/systemd/user/hfut-ai4s-gateway.service`（或 `$XDG_CONFIG_HOME` 下） | 用 `systemctl --user enable --now` 启用 |

`hfut-ai4s autostart status` 查看状态，`autostart off` 取消。状态在 macOS 和 Linux 上会向 `launchctl` / `systemctl` 确认是否已加载或启用；系统工具不可用时退回检查文件是否存在。

> [!IMPORTANT]
> 自启使用当前用户的登录会话。Windows 服务运行在独立的会话里，登录浏览器的窗口用户看不到。

自启只负责启动网关；ticket 过期时由第一个请求触发登录。

## 状态页与请求统计

在浏览器打开 `http://127.0.0.1:8787/`，或执行 `hfut-ai4s panel`，可以看到 WebVPN ticket 状态、并发队列、最近错误和请求统计。页面每 5 秒刷新。

* 状态页的数据来自 `GET /panel/status`；加 `?validate=1` 会顺带校验 ticket，校验结果缓存 30 秒，页面轮询不会反复探测 WebVPN。
* 请求统计只针对 `/v1/*`：总数、成功、客户端错误、失败、客户端取消、上游 429/重试/续期次数，以及最近 50 条请求（方法、路径、状态、耗时）。不保存请求头、请求体和查询字符串。
* `hfut-ai4s status` 和 `/admin/status` 返回同样的计数；`status` 还会列出最近 5 条请求。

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

日常用 `hfut-ai4s status`、`hfut-ai4s login`、`hfut-ai4s logout` 和 `hfut-ai4s panel` 即可。下面的接口留给脚本：`/health` 和 `/panel/status` 不需要管理 token（局域网设备访问 `/panel/status` 需要网关 key）；`/admin/*` 需要请求头 `x-admin-token: <数据目录 admin-token.txt 的内容>`，且只在本机可用，局域网设备访问会得到 403。`/health` 对局域网设备只返回 `ok`、名称和版本。

| 方法 | 路径 | 作用 |
| :--- | :--- | :--- |
| GET | `/health` | 健康状态与版本，只读本地状态 |
| GET | `/panel/status` | 状态页数据；本机免 key，局域网设备需网关 key；`?validate=1` 校验 ticket |
| GET | `/admin/status` | ticket 是否存在、队列、登录状态与冷却剩余时间、最近错误与请求统计 |
| GET | `/admin/status?validate=1` | 同上，并额外校验当前 ticket 是否仍被 WebVPN 接受，结果在 `ticketValid` |
| POST | `/admin/invalidate` | 清除 ticket；body 为 `{"login":true}` 时同时打开浏览器登录 |
| POST | `/admin/login` | 立即打开浏览器完成 WebVPN 登录并等待 ticket，跳过冷却；body 为 `{"fresh":true}` 时先清空登录浏览器的 profile |
| POST | `/admin/logout` | 清除 ticket 和登录浏览器的 profile，不重新登录；登录正在进行时返回 409 |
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
* `/v1/models` 的缓存兜底可能已过期，或是内置的四款模型；平台恢复后应重新获取实时列表，响应头 `X-Gateway-Cached` 可用来区分
* 状态页不显示 ticket 的过期时间：ticket 是会话 cookie，没有可读的过期时间，只显示上次校验的结果和时间
* 网关自身不提供 HTTPS；局域网模式是明文 HTTP，跨不可信网络请按「局域网访问」的说明使用 Tailscale 或自行在前方做好认证的反向代理
* 学校调整 WebVPN 地址、ticket 名称或登录页时，需要相应调整配置或代码
