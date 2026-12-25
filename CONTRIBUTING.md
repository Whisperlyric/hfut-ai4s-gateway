# 参与贡献

感谢你对 hfut-ai4s-gateway 的兴趣。下面几条指南可以帮助你上手。

## 搭建环境

构建与运行的步骤见[开发文档](docs/development.md)。

### 欢迎的 issue

* [Bug](https://github.com/Whisperlyric/hfut-ai4s-gateway/issues?q=is%3Aissue+is%3Aopen+label%3Abug)：网关停止工作，或出现预期之外的错误。
* 登录与续期：让 WebVPN 登录更可靠、更省事。
* 安全：可能造成安全漏洞的问题。请勿公开披露：先开一个不含漏洞细节的 issue，维护者会私下联系你。

### 较难评审的 issue

* 新功能：新的接口字段、环境变量或命令会扩大项目的表面积，日后难以移除。
* 大范围重构：很有价值，但评审和合并需要更久。
* 大段新增文档：小修小补很欢迎；大段新增会带来长期的维护成本。

### 可能不予接受的 issue

* 破坏兼容性的改动：`/v1/*` 的转发行为、`HFUT_AI_*` 环境变量、命令行用法。
* 让日常使用变复杂的改动。
* 给维护者带来长期负担的改动。
* 保存 CAS 密码或识别验证码的自动登录：网关把登录交给浏览器完成，这类功能属于另一类工具的范畴。

## 提出非平凡的改动

> “非平凡”指 bug 修复和小幅文档更新之外的改动。拿不准的话，请先开 issue 问。

提交非平凡的 Pull Request 之前，请先开一个 issue 讨论并听取维护者的反馈。这能帮助我们理解改动的背景，以及它与项目方向的关系；也能避免重复劳动，或者把时间花在无法接受的改动上。

提案里请写清楚：

* 要解决的是什么问题
* 为什么重要
* 会怎么被使用
* 打算怎么测试

有余力的话，附上你希望看到的文档草稿。

## Pull Request

**提交信息**

标题采用下面的形式：

    <type>(<scope>): <description>

`type` 取 `feat`、`fix`、`refactor`、`docs`、`test`、`chore` 之一；`scope` 可省略，写上时取受影响的模块，例如 `cli`、`service`、`package`、`repo`。描述以小写字母开头，读起来是“This changes the gateway to…”的延续：

    feat(cli): add a key menu for the double-click launcher
    fix(login): wait for a ticket the WebVPN accepts
    docs: describe how to install from GitHub

反例：

    update code
    fix bug
    修复了一些问题

**测试**

请附上测试。针对行为编写，避免绑定实现细节。

**新依赖**

运行时保持零依赖。确实需要新增时，请说明它为什么必要，以及试过哪些替代方案。

## 需要帮助？

开一个 [issue](https://github.com/Whisperlyric/hfut-ai4s-gateway/issues) 提问。
