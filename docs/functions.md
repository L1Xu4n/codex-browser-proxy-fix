# 函数与流程

源文件：`scripts/codex-browser-proxy.mjs`。所有实际修复都应先检查，再预览、备份、修改，最后由用户重启应用并通过官方工具验证。

| 函数 | 作用 |
| --- | --- |
| `sha256` | 计算文件内容指纹，用于确认原文件、补丁和备份是否一致。 |
| `parseProxy` | 只接受带明确端口、无账号密码的本机 HTTP/HTTPS 代理地址。 |
| `requireRegularFile` | 拒绝符号链接、多重硬链接、目录等非普通文件，减少误读恢复文件的风险。 |
| `readText` | 限制文件大小并检查 UTF-8，避免错误地重写未知编码。 |
| `samePath` | 按 Windows 的路径大小写规则比较路径。 |
| `findTarget` | 从清单找出唯一候选运行时，核对 Node 和入口文件都在预期目录中。 |
| `recoveryPaths` | 生成同一启动文件对应的备份、校验记录和锁文件路径。 |
| `inspectTarget` | 只读判断未修复、已修复、已回滚或已有手动补丁，并校验恢复文件。 |
| `targetIdentity` | 将恢复记录绑定到一个规范化的运行时路径，防止跨目录搬用备份。 |
| `buildPatchedSource` | 在已识别的入口导入语句后插入代理变量，保留其他代码和换行风格。 |
| `checkLauncher` | 检查目标 Node 的代理选项并解析语法；不执行入口代码。 |
| `probeProxy` | 测试指定的本机端口能否建立 TCP 连接；不验证账号，也不发送网页数据。 |
| `replaceChecked` | 写入临时文件，复核当前文件哈希，再替换目标。 |
| `withLock` | 防止本工具同时写同一个入口；已有锁不会被强行删除。 |
| `applyFix` | 组织预览、校验、备份和修复；相同补丁重复执行不会重复插入。 |
| `performApply` | `applyFix` 内部步骤，在加锁后重新读取并验证目标。 |
| `rollbackFix` | 只恢复有完整、匹配校验记录的同版本备份。 |
| `performRollback` | `rollbackFix` 内部步骤，恢复已验证的备份字节并保留恢复记录。 |
| `main` | 解析命令参数；不写命令时默认执行只读检查。 |

## 原启动代码

补丁里新增的 `Object.assign(process.env, ...)` 是 JavaScript 的标准方法调用，用于设置当前启动进程的代理变量。`cua_repl.launch()` 属于 Codex，工具不重新实现它，也不修改其身份或权限检查。

## 测试辅助函数

| 函数 | 作用 |
| --- | --- |
| `fixture` | 创建一个独立临时安装目录；测试结束仅清理这个目录。 |
| `validateFixture` | 用测试机的 Node 检查生成代码的语法，不启动浏览器服务。 |
| `noNetworkProbe` | 在文件安全测试中替代代理连接，避免依赖真实网络。 |
| `options` | 组合测试用的校验和网络依赖，让测试不修改真实安装。 |

临时目录测试和真实 Chrome 操作测试是两种不同证据，不能互相替代。
