# 参与开发

请先阅读 [README](README.md) 的版本要求、权限说明和已知限制。Nexus 通过官方公开服务扩展 DSH；原生会话、执行、审批和恢复由 DSH 管理。

## 问题反馈

在 [Issues](https://github.com/yuqiguang/dsh-nexus/issues) 提供插件/DSH 版本、操作系统、复现步骤、预期与实际结果，以及脱敏后的错误信息。涉及编码工具时补充工具种类、版本和运行模式。

不要附带账号数据、凭据文件、带认证的地址、原始会话历史或含私人内容的工作区。优先提供独立的小型复现项目和本地夹具。

## 修改与验证

默认开发宿主为 DSH 0.3.0-rc.2，Node.js 需要满足 `^24.22.3 || >=26.13.1`。按顺序运行：

```bash
npm ci
npm run check
npm run build
npm test
```

涉及 DSH 生命周期、审批、渠道投递或恢复时，再运行 `npm run smoke`。构建、测试和集成检查应串行执行；资源有限时先停止其他 DSH 实例。集成检查使用临时目录和本地夹具，真实账号或渠道消息测试需另行明确安排。

Gemini 原生协议测试默认跳过；将 `NEXUS_GEMINI_CLI` 指向推荐版官方包的 `bundle/gemini.js` 后运行 `dist/test/gemini-native.test.js`。测试使用官方假模型响应生成器，验证实际 ACP、私有 MCP 工具、提问和续接，无需账号或真实模型请求。CI 会下载推荐版官方包并启用此测试；模拟 ACP 单元测试不能替代它。

核对其他 DSH 版本时，使用隔离兼容检查，不改动日常运行的 profile：

```bash
npm run compat -- --version 0.2.2-rc.5 --smoke
npm run compat -- --version 0.3.0-rc.2 --smoke
npm run compat -- --version 0.2.1-rc.2 --version 0.2.2-rc.5 --smoke
# 先切换到满足预览宿主要求的 Node，再运行：
npm run compat -- --version 0.2.3-alpha.3 --smoke
```

命令在新的临时源码快照中安装同版本宿主包及其 Cordis、zod、React 和 React DOM，依次执行类型检查、构建、完整测试、四个插件入口加载和可选的原生集成检查。保留插件兼容范围，并保留非宿主依赖锁定结果；日志与覆盖报告的位置会输出到终端。省略 `--smoke` 时不运行原生集成；npm 和 pnpm 缓存均已准备时可加 `--offline`。运行 Node 版本必须满足目标宿主要求：0.2.2-rc.5 要求至少 24.9.0；0.2.3-alpha.3 与 0.3.0-rc.2 要求 `^24.22.3 || >=26.13.1`，使用 React/React DOM 19.3.1 起的 19.x；默认开发 Cordis 为 4.2.0，旧预览宿主使用 4.2.0-alpha.2。GitHub 的 **DSH compatibility** 工作流可手动运行各版本的同一流程，报告不包含真实账号、桌面或生产服务器验收。

Antigravity 原生端点检查可用 `NEXUS_ANTIGRAVITY_CLI=/绝对路径/agy node --test dist/test/antigravity-native.test.js` 运行。它仅使用本地 HTTP 服务与虚构密钥，验证官方 CLI 将模型请求、路径前缀与 API key 发往自定义 Base URL，以及拒绝认证时的密钥脱敏；不登录或联系真实模型账号。

SSH 部署集成调用本机 OpenSSH `ssh`、`scp`，连接隔离的回环 SSH 服务和 HTTP 示例应用，检查两次发布、应用回退、失败、取消、断线核对和恢复。测试机需要这些 OpenSSH 客户端；原生发布实际采用的上传协议以报告记录为准，生产服务器需另行验收。

测试用 Node 应位于普通安装目录或专用缓存目录。Linux 宿主的 `workspace-write` 沙箱使用独立 `/tmp`，放在 `/tmp` 的 Node 运行时会被隐藏，不能用于原生工作树等检查。

DSH 0.2.3 的提示词更新会保留历史系统消息并追加带来源的替换记录。核验实时设置时，按公开的 `source.sections`、`reset` 和片段状态读取当前生效内容；不能要求新设置出现在拼接历史的开头，也不能把历史中仍保留的旧设置判为当前设置。

受限本地检查、独立验证和派发用例都依赖非特权用户命名空间。`npm test` 在缺少 `bubblewrap`、`iproute2`，或内核拒绝非特权用户命名空间时**跳过并说明缺少哪一项**（例如 `# bubblewrap (bwrap) is not installed`），不会静默通过；`npm run smoke` 会真实走这条路径，缺少依赖时直接失败。CI 自动安装 `bubblewrap`，并解除 Ubuntu 24.04 的 AppArmor 用户命名空间限制，再用一次裸 `unshare --user` 确认能力真的可用，因此真实隔离覆盖不会因本机缺少依赖而丢失。

先说明可复现的问题及原因，再在失败边界做最小修改。不要修改 `node_modules`、复制 DSH 执行循环，或为修复界面/投递而重跑用户任务。远程消息必须绑定明确的所有者，审批和工作区边界不得扩大。

PR 请说明改动后的行为、验证结果及未覆盖的范围。新增依赖时更新锁文件和 [第三方说明](THIRD_PARTY_NOTICES.md)；发布步骤见 [PUBLISHING.md](PUBLISHING.md)。
