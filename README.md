# Codex 浏览器代理故障排查与修复

记录 Windows 上 `nodeRepl.fetch request failed` 的一次实测修复，并提供可备份、可回滚的本地工具。

**不是 OpenAI 官方修复，也不是所有同名错误的通用解法。** 本方案适用于：本机需要 HTTP/mixed 代理访问相关服务，浏览器扩展能够被发现，但真正读取网页或操作标签页失败。不要把代理补丁用于解释全部连接故障。

## 先判断是否适用

本次故障同时出现以下现象：

- Chrome、Edge 扩展已开启，工具能发现浏览器。
- `listTabs`、`createBrowserTab` 等实际操作约 21 秒后失败。
- 报错为 `nodeRepl.fetch request failed`。
- 重置工具的 JavaScript 会话没有恢复连接。
- 本机已启用 HTTP 代理，但当前 CUA 启动配置没有显式代理变量。

如果报错是扩展未安装、没有权限、Native Messaging 注册缺失、网页自身错误或登录过期，应先处理对应问题。**本工具不修复这些问题，也不更改它们的权限。**

## 本次原因分析

### 实测证据

验证日期：**2026-09-18**。

| 项目 | 观察结果 |
| --- | --- |
| 桌面应用 | Windows MSIX `26.915.3509.0` |
| CUA 插件 | `26.915.31029` |
| 插件所用 Node | `v24.21.0` |
| 扩展发现 | Chrome、Edge 均成功 |
| 实际网页操作 | 修复前均失败 |
| 同一 Node 直连公开 HTTPS 页面 | 10 秒超时 |
| 同一 Node 使用本机已有代理 | 约 0.7 秒收到 HTTP 403 |
| 加入代理变量后仅重置工具会话 | 仍失败 |
| 保留补丁并完整重启应用 | Chrome 标签列表、读页、点击、跳转和关闭测试标签页均通过 |

这里的 **403 只证明请求到达服务器**，不代表身份验证成功，更不能替代浏览器操作测试。对照请求没有携带登录信息；真正恢复的依据是重启后通过官方浏览器工具完成了读页和点击。

### 可以得出的结论

本机的可行修复方向是：让浏览器控制组件启动的运行时明确使用现有代理。Windows 系统代理已经开启，并不等于这条运行时请求链路实际使用了它。

`NODE_USE_ENV_PROXY=1` 用于启用 Node 的环境代理支持，`HTTP_PROXY`、`HTTPS_PROXY` 指定代理，`NO_PROXY` 保留本地通信直连。这些设置需要在相关新进程启动时生效。此次补丁放在启动入口调用 `cua_repl.launch()` 之前；仅重置 JavaScript 会话未恢复，而完整退出、重新启动应用后恢复。

### 仍然不能断言的部分

- 未读取故障进程的完整环境，不能把配置文件没有变量直接当成进程环境的完整证据。
- 没有定位具体是哪一层过滤、遗漏或没有使用代理变量。
- 没有做“撤掉补丁、再次完整重启”的反向实验，不能排除重启本身也有贡献。
- Edge 与内置浏览器的标签列表恢复；它们的页面点击未独立复测。
- 没有验证原生 Windows 桌面控制，也没有执行真实业务页面的提交或登录。

因此，更准确的结论是：**这一代理配置与完整重启的修复路径已在本机验证，尚不能归纳为所有同名报错的唯一根因。**

## 双击修复

先保存正在进行的任务并保持代理软件运行，然后双击 `Repair-CodexBrowserProxy.cmd`。它先检查 Codex 的运行时，再读取 Windows 中已启用的代理设置，找不到时使用当前 `HTTPS_PROXY` 或 `HTTP_PROXY`。代理须为带明确端口的本机 HTTP 或 mixed 代理。成功后完整退出并重新打开 Codex。

如果检测到已有手动代理设置，窗口会提示并保留原文件。需要手动指定端口时，可在仓库目录运行下面的命令，将 `7890` 换成实际端口。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Repair-CodexBrowserProxy.ps1 -Proxy http://127.0.0.1:7890
```

## 命令行检查和修复

无需安装 npm 依赖。`repair.cmd` 使用 Codex 自带的 Node 执行工具，并根据 `.mcp.json` 单独选择修复目标。支持两种 Windows 运行时布局。

| 清单中的启动方式 | 修复目标 |
| --- | --- |
| `node_repl.exe --require-browser-access` | 同一运行时下的 `bin/node_modules/@oai/browser-desktop/scripts/browser-service.mjs` |
| `node.exe` 启动 `cua-repl.mjs` | 清单中指向的 `bin/node_modules/@oai/cua-repl/bin/cua-repl.mjs` |

在仓库目录打开终端进行只读检查。

```powershell
.\repair.cmd inspect
```

此命令只检查，不修复。确认显示的启动文件属于当前安装。工具只在缓存清单指向**唯一候选运行时**时继续；唯一候选也不等于已证明它被当前进程使用。遇到多个版本时，请先核对应用当前使用的清单，再显式指定：

```powershell
.\repair.cmd inspect --manifest "实际的 unified-computer-use 版本目录\.mcp.json"
```

接下来查看你的代理软件，找到 **HTTP 或 mixed 端口**。下面的 `7890` 只是示例，不一定是你的端口；不要填 SOCKS-only 端口。

```powershell
# 预览：不修改启动文件，不创建备份或锁文件。
.\repair.cmd apply --proxy http://127.0.0.1:7890 --dry-run

# 确认路径和端口后修复。
.\repair.cmd apply --proxy http://127.0.0.1:7890
```

如需 `--manifest`，检查、修复和回滚时都传入同一个已确认清单。

双击入口与命令行共用修复流程。

1. 检查目标路径、启动结构、现有补丁和恢复文件。
2. 检查目标 Node 的代理能力，再对补丁后的文件做语法检查。旧版需要 `--use-env-proxy`，新版需要 `node:http` 的 `setGlobalProxyFromEnv`。
3. 测试你明确指定的本地代理端口能否连接。端口能连接不等于它一定是可用的 HTTP 代理。
4. 创建同目录原文件备份和 SHA-256 校验记录。
5. 写入代理配置并保留原代码。新版优先使用运行时已有的代理设置，指定的地址作为后备，同时保留已有的 `NO_PROXY` 条目并追加本机直连地址。

**保持代理软件运行，完整退出并重新打开 Codex。** 只关闭一个窗口、刷新网页或重置工具会话都不能代替本次验证所需的完整重启。工具不会替你终止任何应用或任务。

## 重启后怎么确认修好了

让 Codex 使用官方 Chrome 扩展依次完成：

1. 列出浏览器标签页。
2. 新开 `https://example.com/`，实际读到 `Example Domain` 和正文。
3. 点击页面的 `Learn more` 链接。
4. 确认跳到 `https://www.iana.org/help/example-domains`，实际读到目标页面内容。
5. 只关闭刚才新建的测试标签页，保留原有页面。

只有发现浏览器、看到扩展开启、代理端口连通或收到 HTTP 响应，都不算完整验证。测试时不要使用需要提交表单、付款、修改账号或操作学习记录的页面。

## 回滚与已有手动补丁

对**由本工具创建**的补丁：

```powershell
.\repair.cmd rollback --dry-run
.\repair.cmd rollback
```

回滚后也需要完整重启应用。工具会核对备份和当前文件哈希；如果文件在修复后被应用更新或被其他人修改，它会拒绝覆盖。备份和校验记录会保留，便于审计和重复操作。

如果 `inspect` 返回 `unmanaged-proxy-settings`，说明已有手动设置或其他工具的代理代码。这不是“修复失败”。**不要重复覆盖已有补丁**。如果它已经能正常使用，保持不变即可；需要撤销时，只使用当初保存的同版本备份。工具不会自动接管或回滚来源未知的补丁。

如果出现残缺恢复文件、损坏备份或锁文件，先停止操作并核对。不要为让命令继续而随意删除备份、锁或校验记录。

文件写入不是跨多个文件的断电事务。异常中止可能留下仅有备份的中间状态，工具会停止并要求人工核对；不要把这种保护性退出当成可以强制覆盖的理由。锁只协调本工具，无法阻止应用更新器或其他程序同时修改文件，修复时应避免运行更新。

## 应用更新后再次报错

应用更新可能替换入口文件，或切换到新的运行时目录。旧补丁存在不代表当前进程还在使用它。

1. 再次 `inspect`，确认实际清单、运行时和启动文件。
2. 对**新版原文件**做新的备份和预览。
3. 只有结构仍受支持、代理端口正确时才重新修复。
4. 完整重启后重新进行读页和点击测试。

**不要用旧版整份启动文件覆盖新版。** 工具遇到未识别结构会停止，这是为了保留新版可能新增的行为和检查。

## 脚本做不到什么

- 只接受上表中的两种 `.mcp.json` 和运行时布局。升级后可先运行 `inspect` 确认。
- 不修复代理软件、服务端故障、证书问题、登录问题或扩展权限问题。
- 不自动判断多个缓存版本里哪一个正在运行。
- 不修改系统代理、注册表、浏览器配置或用户级环境变量。
- 不关闭证书校验、身份验证、沙箱、trusted-service 或权限检查。
- 不读取密码、Cookie、浏览器历史、账号令牌或完整诊断日志。
- 不自动重启应用，也不通过内部接口绕过官方浏览器控制工具。
- 只保护文件内容及基础 mode，不承诺保留全部 Windows 文件元数据，例如自定义 ACL、备用数据流、时间戳。如果启动文件有特殊安全属性，请不要使用自动修复。

## 验证范围

上面的真实 Chrome 操作测试针对旧版启动方式。仓库脚本在隔离的临时目录验证新版运行时的识别、修复、重复执行和逐字节回滚，并覆盖损坏备份、并发编辑、路径越界和已有手动补丁保护。

新版已在实际安装上运行只读检查，识别出已有的手动代理设置。新版浏览器操作仍待实测。

运行测试：

```powershell
npm run check
npm test
```

测试需要 Node 20 或更新版本；真正修复前仍会另行检查目标 Codex Node 的代理能力。GitHub Actions 在 Windows / Node 24 上运行测试，不使用账号、扩展或真实浏览器。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `Repair-CodexBrowserProxy.cmd` | 双击打开修复窗口 |
| `Repair-CodexBrowserProxy.ps1` | 读取本机代理并调用命令行工具 |
| `scripts/codex-browser-proxy.mjs` | 检查、修复、备份校验和回滚 |
| `repair.cmd` | 使用已有运行时启动工具 |
| `tests/repair.test.mjs` | 隔离环境的保护措施测试 |
| `docs/functions.md` | 函数作用及执行流程 |
| `.github/workflows/test.yml` | Windows 自动测试 |
| `LICENSE` | MIT 开源许可证 |

不要公开 `.env`、完整 MCP 配置、日志、带查询参数的私人网页地址、备份或本机诊断记录。提交问题时，只提供脱敏的版本号、错误类型、是否使用代理以及哪一步验证失败。

## 参考资料

- [Node.js：NODE_USE_ENV_PROXY](https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_env_proxy1)
- [Node.js：HTTP 代理支持](https://nodejs.org/docs/latest-v24.x/api/http.html#built-in-proxy-support)
- [OpenAI：浏览器扩展说明](https://learn.chatgpt.com/codex/chrome-extension)
- [openai/codex #44364：社区故障报告](https://github.com/openai/codex/issues/44364)
- [2026-09-12 的启动入口补丁及验证记录](https://github.com/openai/codex/issues/44364#issuecomment-5643411038)
- [内置浏览器的独立验证记录](https://github.com/openai/codex/issues/44364#issuecomment-5665682351)
- [openai/codex #44697：相似症状报告](https://github.com/openai/codex/issues/44697)

GitHub issue 和评论属于社区个案，不等同于官方根因确认或兼容性承诺。本仓库独立实现修复工具，没有打包或重新分发 Codex 运行时。

## 初学者需要理解的三点

1. **环境变量**是进程启动时获得的一组配置，系统代理和运行时代理不是同一个设置入口。
2. **备份与哈希**分别用于保存原文件、检查文件有没有变化；不是用来绕过权限的。
3. **修复验证**要检查最终功能。文件修改成功不等于浏览器能操作，HTTP 403 也不等于登录成功。
