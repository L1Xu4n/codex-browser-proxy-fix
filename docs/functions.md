# 函数与流程

双击 `repair.cmd` 会启动 `Repair-CodexBrowserProxy.ps1`。该脚本先调用 `repair.cmd inspect`，发现已有手动代理设置时直接退出。`Resolve-BrowserProxy` 读取传入的 `-Proxy`、Windows 代理设置或当前环境变量，并验证地址为无凭据的本机 HTTP/HTTPS 代理。检查通过后调用 `repair.cmd apply`。

`scripts/codex-browser-proxy.mjs` 提供两种入口共用的修复和回滚流程。

| 函数 | 作用 |
| --- | --- |
| `sha256` | 计算文件内容指纹，用于确认原文件、补丁和备份是否一致。 |
| `parseProxy` | 只接受带明确端口、无账号密码的本机 HTTP/HTTPS 代理地址。 |
| `requireRegularFile` | 拒绝符号链接、多重硬链接、目录等非普通文件，减少误读恢复文件的风险。 |
| `readText` | 限制文件大小并检查 UTF-8，避免错误地重写未知编码。 |
| `samePath` | 按 Windows 的路径大小写规则比较路径。 |
| `resolveRuntimeFile` | 核对 Node 或新版浏览器服务的真实路径位于预期运行时目录。 |
| `findTarget` | 根据清单识别旧版启动文件或新版浏览器服务，核对它与 Node 属于同一运行时。 |
| `recoveryPaths` | 生成同一启动文件对应的备份、校验记录和锁文件路径。 |
| `hasProxySettings` | 识别本工具标记、旧手动脚本标记及已有的代理变量或代理初始化代码。 |
| `inspectTarget` | 只读判断未修复、已修复、已回滚或已有手动补丁，并校验恢复文件。 |
| `targetIdentity` | 将恢复记录绑定到一个规范化的运行时路径，防止跨目录搬用备份。 |
| `buildBrowserServiceSource` | 确认新版服务导出 `handleRpc`，再生成代理配置，兼容 Node 客户端使用的两种 IPv6 回环地址写法。 |
| `buildPatchedSource` | 按布局生成对应补丁，保留原代码及换行风格。 |
| `checkLauncher` | 检查目标 Node 的代理能力，并只解析生成文件的语法。 |
| `probeProxy` | 测试指定的本机端口能否建立 TCP 连接；不验证账号，也不发送网页数据。 |
| `replaceChecked` | 写入临时文件，复核当前文件哈希，再替换目标。 |
| `withLock` | 防止本工具同时写同一个入口；已有锁不会被强行删除。 |
| `applyFix` | 组织预览、校验、备份和修复；相同补丁重复执行不会重复插入。 |
| `performApply` | `applyFix` 内部步骤，在加锁后重新读取并验证目标。 |
| `rollbackFix` | 只恢复有完整、匹配校验记录的同版本备份。 |
| `performRollback` | `rollbackFix` 内部步骤，恢复已验证的备份字节并保留恢复记录。 |
| `main` | 解析命令参数。使用 `repair.cmd inspect` 可执行只读检查。 |

## 代理配置位置

旧版在 `cua_repl.launch()` 启动前为进程设置代理环境变量。新版在 `browser-service.mjs` 顶部调用 Node 的 `setGlobalProxyFromEnv`，优先使用已有代理变量并保留本机通信直连。

## 测试辅助函数

| 函数 | 作用 |
| --- | --- |
| `fixture` | 创建一个独立临时安装目录；测试结束仅清理这个目录。 |
| `validateFixture` | 用测试机的 Node 检查生成代码的语法，不启动浏览器服务。 |
| `noNetworkProbe` | 在文件安全测试中替代代理连接，避免依赖真实网络。 |
| `options` | 组合测试用的校验和网络依赖，让测试不修改真实安装。 |

临时目录测试和真实 Chrome 操作测试是两种不同证据，不能互相替代。
