# 从源码运行

## 只运行

- [Node.js](https://nodejs.org) 24 或更高版本：直接运行 TypeScript 源码，无需编译
- Chrome 或 Edge：登录 WebVPN 时打开浏览器

```shell
git clone https://github.com/Whisperlyric/hfut-ai4s-gateway.git
cd hfut-ai4s-gateway
node bin/hfut-ai4s-gateway.js start
```

不需要 `npm install`。Windows 也可以双击 `start.cmd`。不执行 `npm link` 时，`hfut-ai4s` 命令要写成 `node bin/hfut-ai4s-gateway.js <命令>`。

## 开发

在仓库根目录：

```shell
npm ci
npm link
hfut-ai4s start
```

> [!NOTE]
> 运行与测试只依赖 Node 本身。`npm ci` 安装的是类型检查和构建用的开发依赖，并顺带执行一次构建。

## 运行

```shell
npm run serve     # 前台运行，直接看日志
npm start         # 后台启动，等同于 hfut-ai4s start
```

## 测试

```shell
npm test
```

全部使用本机 mock 上游，无需 ticket 或 API Key。`test/package.test.ts` 会真实地打包、安装并运行一次，需要先装开发依赖。

## 类型检查

```shell
npm run typecheck
```

## 构建

```shell
npm run build
```

把 `src/` 编译到 `dist/`。`npm ci`、`npm pack` 和 `npm publish` 时会自动执行。发布包只带编译后的 JavaScript；源码检出则由 Node 直接运行 TypeScript。npm 11.21 的全局 git 安装会在 prepare 阶段找不到 tsc，因此当前不用 `npm install -g github:...`。

推送或提 PR 时，GitHub Actions 会在 Windows 和 Linux 上依次运行测试、类型检查和一次真实的打包安装；推送 `v*` 标签时，Release 工作流会把 tgz 附到对应 Release。

## 仓库结构

```
.
├── bin/hfut-ai4s-gateway.js     # 命令入口：hfut-ai4s 与 hfut-ai4s-gateway
├── src/                         # TypeScript 源码，Node.js 24 直接运行
│   ├── index.ts                 # 服务进程入口：先占端口，再初始化数据目录
│   ├── cli.ts                   # 命令行、按键菜单、后台启动与登录自启
│   ├── gateway.ts               # HTTP 服务：路由、局域网访问规则、状态页、统计
│   ├── panel.ts                 # 状态页 HTML
│   ├── stats.ts                 # /v1 请求统计
│   ├── models-cache.ts          # /v1/models 缓存与内置模型
│   ├── proxy.ts                 # 经 WebVPN 转发，保持 ticket 可用，重试 429/503
│   ├── login.ts                 # 登录的 single-flight 与冷却
│   ├── browser-login.ts         # 打开登录浏览器，等到 ticket 可用
│   ├── cdp.ts                   # DevTools 协议的最小客户端
│   ├── webvpn.ts                # WebVPN 地址映射、请求头、ticket 探测
│   ├── stream-bridge.ts         # 流式请求：非流式上游 → SSE
│   ├── sse.ts                   # 把完整回复切成 SSE 事件
│   ├── upstream.ts              # 上游请求：连接/空闲超时、DoH 回退
│   ├── resolve.ts               # FakeIP 识别与 DoH 解析
│   ├── queue.ts                 # 并发名额
│   ├── cookie-store.ts          # ticket 文件
│   ├── file-log.ts              # 滚动日志
│   ├── config.ts                # 环境变量与数据目录
│   └── errors.ts, util.ts       # 错误类型、工具函数与地址判断
├── scripts/start-hidden.ps1     # 登录自启用的无窗口启动脚本
├── docs/                        # 客户端接入、配置与本文档
├── cc-switch/                   # CC Switch 接入说明与 DSH 示例
├── dsh-provider.example.yml     # DSH provider 示例
├── test/                        # node:test 测试，全部走本机 mock 上游
├── start.cmd, stop.cmd          # 双击启动 / 停止
├── tsconfig.build.json          # 发布包的编译配置，输出到 dist/
└── .github/workflows/           # GitHub Actions
```

## 交给 AI Agent 部署

想让 Codex、DSH 等 AI Agent 代劳，可以把本仓库地址发给它，并附上这句话：

> 请阅读 `https://github.com/Whisperlyric/hfut-ai4s-gateway` 的 `docs/development.md`「交给 AI Agent 部署」，按当前操作系统帮我部署好本地网关，并用 `/health` 与 `/v1/models` 验证连通性（统一认证由我本人在弹出的浏览器里完成，API Key 由我自行填进客户端，两者都请留在本机）。

执行步骤：

1. 安装并启动：`npm install -g https://github.com/Whisperlyric/hfut-ai4s-gateway/releases/latest/download/hfut-ai4s-gateway.tgz`，然后 `hfut-ai4s start`；也可以克隆源码后直接 `node bin/hfut-ai4s-gateway.js start`，不需要 `npm install`。首次会弹出浏览器，请用户本人完成统一认证。
2. 验证：

   ```shell
   # 健康状态：预期 ok: true，并带 name、version、pid
   curl -sS http://127.0.0.1:8787/health

   # 请求穿过 WebVPN 到达校内平台：未带 Key 时预期返回平台的 401 JSON
   curl -sS -i http://127.0.0.1:8787/v1/models
   ```

3. 配置客户端时：
   * Base URL 填 `http://127.0.0.1:8787/v1`，末尾无需追加 `/chat/completions`
   * WebVPN 路径解码出的校内 IP `172.31.x.x` 仅限校园网内直连，校外请使用网关地址
   * Codex 经 CC Switch 接入，见 [`cc-switch/README.md`](../cc-switch/README.md)
