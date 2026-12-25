# 验收：charlie 与言出 APK 手机控制提速（2026-12-17）

对应方案：`docs/方案-charlie与言出APK-20261217.md`；评估：`docs/评估-charlie与言出APK-20261217.md`。

## 1. 结论

代码已改完，两轴审查发现的 Spec 边界问题已修，单元测试、类型检查、APK 构建和模拟器安装/启动通过。**未提交、未推送、未重启线上服务、未装真机**；线上 token 收益与真机执行结果尚未验证。

## 2. 改动清单

charlie（`C:/Users/user/Documents/研究/dot`）：

- `build/dot-core/src/task-declared.ts`：新增 `isPhoneFocusedTask` 与 `PHONE_ONLY_TOOL_NAMES`；手机定向任务没显式 `allowed_tools` 时自动只给 `phone` / `phone_task`；显式声明优先，空数组/非数组维持旧语义；点名其他服务或电脑的任务不收窄。
- `build/dot-core/src/hands/phone-task.ts`：`run` 摘要在 `done/failed/cancelled` 时不再追加「接下来用 phone_task status/wait 跟进」。
- 测试：`task-declared.test.ts`、`dispatch/task-tools.test.ts`、`hands/phone-task.test.ts`。
- 文档：`docs/评估-charlie与言出APK-20261217.md`、`docs/方案-charlie与言出APK-20261217.md`、本文件、`docs/INDEX.md`。

言出 APK：

- `allbot-src/mobile/core/src/main/kotlin/com/wangzan101/mika/core/agent/LocalCommands.kt`：`cleanAppQuery` 去口语前后缀，`系统设置/手机设置/安卓设置 → 设置` 别名，精确匹配且唯一才命中；`LocalCommandsTest.kt` 补口语名、同名不猜、精确同名优先、不误命中「微信读书」等用例。
- 构建副本 `C:/mika-copy` 已同步同一份源码并产出 `app/build/outputs/apk/debug/app-debug.apk`。

## 3. 两轴审查（Matt Pocock `code-review`，并行独立子代理）

### Standards

- 流程项：`docs/INDEX.md` 未登记新文档 → 已补 3 条。
- 流程项：`LocalCommands.kt` / `LocalCommandsTest.kt` 在 `allbot-src/mobile` 仓库是未跟踪文件（`??`），本轮不提交；上线前提交时必须 `git add` 这两个文件。
- 判断性提示（未改动，记录在案）：`LocalCommands.run()` 四个分支重复取工具/执行/构造结果；`resolveApp` 三段同形筛选；`LocalCommandsTest` 的 `Setup` 与 `Harness` 构造重复；`tapText` 深入 `ToolDispatcher` 内部；`declaredAllowedTools` 同时管声明解析和意图分类；终态字符串是内联 primitive；新测试断言了提示词字面。均不阻塞。

### Spec

- 缺失：规格前缀 `这台?手机(上的?)?`，实现原先只认 `这台手机` / `手机`，不认「这手机」 → 已改成 `(?:这台?)?手机(?:上的?)?`，并补测试「打开这手机上的设置」。
- 实现错：`allowed_tools` 为非数组（字符串/null）时会落入自动收窄，规格要求显式声明优先/其余返回 null → 已改为只要 `allowed_tools` 键存在且不是数组就返回 null，并补测试。
- 实现错：`PHONE_ACTION_RE` 把 `phone_task/phone/言出/mika` 当操作意图，导致无动作的「手机和 mika 同步了」也会收窄 → 已从动作正则删掉这几个词，只保留真实操作/对象词。
- 同义词「企业微信」是合理扩展，未改。

## 4. 上线前测试（verification-loop）

- Build：PASS（言出 `:app:assembleDebug` BUILD SUCCESSFUL，最新 APK 于 20:05 重编，111 MB；charlie 为 TypeScript 直载，无独立打包步骤）。
- Types：PASS（`node build/tools/run-tests.mjs --tsc` 退出码 0）。
- Lint：N/A（项目未配置 lint；`git diff --check` 通过）。
- Tests：PASS（charlie 定向 `task-declared` 5/5、`task-tools` 5/5、`phone-task` 15/15；charlie 全量 2383/2383；言出 `LocalCommandsTest` 6/6；言出全量 `:core:test` 2941 条完成，36 条既有 Windows 沙箱/工作区测试失败，与 2026-12-16 基线一致：RootfsExtractorTest 14、FakeSandboxContractTest 2、ToolDispatcherSandboxTest 8、WorkspaceFileGateTest 11、SandboxPathsTest 1；3 skipped；无新增失败）。
- Security：PASS（改动 diff 无凭据/令牌；未打印、未提交 token）。
- Diff：charlie 5 个源码/测试文件 + 4 个文档；言出 2 个文件（未跟踪）。
- 模拟器冒烟：PASS（`emulator-5554`，最新 APK `adb install -r` 成功，重启后进程 PID 13119，logcat 无 FATAL EXCEPTION，版本 0.1.6 / versionCode 7）。
- 模拟器端到端任务：NOT PERFORMED（App 未配置模型，点「打开系统设置页面」被「还缺：还没有能用的模型」拦住；这是环境前置，不是本次代码报错）。
- 真机：NOT PERFORMED（未装真机；线上网关未重载）。
- 线上 token 收益：NOT PERFORMED（仅本地静态测量：手机定向任务系统提示词从 3654 字符降到 1887 字符，约少 48%；实际模型 input tokens 需上线后看 `spend_recorded`）。

## 5. 已验证 / 未验证

已验证：

- APK 解析「打开系统设置页面 / 打开设置页面 / 打开设置App / 打开手机设置 / 打开手机上的设置 / 打开这手机上的设置 / 打开这台手机上的设置 / 打开系统设置」全部落到已装「设置」；「打开微信读书」不误命中；同名候选不猜；精确同名优先于别名。
- charlie 手机定向任务工具表只剩 `phone` / `phone_task`，系统提示词同步收窄；跨服务任务不收窄；显式 `allowed_tools` 优先；终态 `run` 摘要不再催跟进。
- 全量 charlie 测试 2383/2383 与 APK 构建/安装/启动结果见第 4 节；言出全量 core 测试仅剩 36 条既有 Windows 沙箱/工作区失败，与本次 LocalCommands 改动无关。

未验证（上线前需要补）：

- 真机或已配置模型环境里跑「打开系统设置页面」的实际步数/耗时/成功率。
- 线上 charlie 重载后的模型 input tokens 与手机任务端到端耗时对比。
- 移动端两个未跟踪文件的正式提交。

## 6. 上线与线上复测（2026-12-17 20:25）

- 提交：charlie `a98e178`（main，未 push）、言出 mobile `7642f8e`（main，未 push）。
- 网关重载：写 `reload-request.json` 后 keeper 于 `12:25:34Z` 重启，PID 2460→41908；`reload-check.mjs` 报「网关加载的是最新代码」；18789 `/api/status` 200、8799 `/health` 200。
- 线上只读任务 `task_82936588035af93ba407d3ca`（`phone_task list`，done）：2 次模型调用 input 3,427 + 3,614 = 7,041 tokens；改前同型任务 `task_57bfa53c908679b01540b963` 为 10,757 + 10,897 = 21,654 tokens，同调用次数少 **67.5%**；步骤只用 `phone_task`；创建→领到 2.88s，创建→done 9.32s（改前 2.50s / 8.13s，墙钟受模型延迟波动）。
- 真机装 APK：改走公网更新源（不走局域网）。版本号升到 `versionCode=8 / versionName=0.1.7`，新 debug APK 签名与旧 0.1.6 一致（Android Debug，SHA-256 `3e0ac749…affcc`）；已上传 `https://relay.example.com/mika/mika-0.1.7.apk`（113,110,970 字节，sha256 `250396cb…4aa82`）并更新 `update.json`，公网 HEAD 200；本机 relay 查询手机当前仍为 0.1.6（`serverVersion=0.1.6`）。
- 待用户操作：手机打开言出 → 设置/关于 → 检查更新 → 下载并安装 0.1.7；安装完成后用测试意图跑 3 次「打开系统设置页面」并记录步数/耗时/token。

## 7. 状态与下一步

已上线 charlie 提交并重载网关；言出新 APK 已构建、模拟器已装，**真机装包与 3 次复测待连接后执行**。未 push、未合远程 main。

