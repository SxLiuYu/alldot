# 方案：charlie 与言出 APK 手机控制提速（实现方案 + 落地方案，2026-12-17）

对应评估：`docs/评估-charlie与言出APK-20261217.md`。

## 1. 实现方案

### 1.1 言出 APK：本地快捷命令认口语 App 名

文件：`allbot-src/mobile/core/src/main/kotlin/com/wangzan101/mika/core/agent/LocalCommands.kt`

- 新增 `cleanAppQuery`：循环去掉口语后缀（`页面|界面|应用|软件|app|页`）和前缀（`这台?手机(上的?)?`），只用于精确匹配前的规范化，不做包含匹配。
- 新增别名表：`系统设置/手机设置/安卓设置 → 设置`。
- `resolveApp` 按顺序尝试：原词 → 清洗后的词 → 别名；每个查询只接受「显示名精确匹配 / 包名精确匹配 / 包名末段精确匹配」，且必须唯一命中；出现同名候选立即返回 null，交给模型看候选。
- 保留原回退逻辑：认不出、找不到、被锁屏/守卫/不可逆确认拦下、执行失败，全部返回 null，由正常模型循环接管。

为什么不做模糊包含：只装了微信时，「打开微信读书」会被误开微信。唯一性 + 精确匹配可以防住这类误开。

测试：`core/src/test/kotlin/com/wangzan101/mika/core/agent/LocalCommandsTest.kt` 补了「打开系统设置页面 / 打开设置页面 / 打开设置App / 打开手机设置 / 打开手机上的设置 / 打开系统设置」、同名不猜、精确同名优先于别名、以及「打开微信读书」不误命中。

### 1.2 charlie：手机定向任务自动收窄工具面

文件：`build/dot-core/src/task-declared.ts`

- 新增 `isPhoneFocusedTask(task)`：任务意图/复述里同时满足：
  - 提到手机/言出/mika/phone/phone_task；
  - 有操作意图（打开、返回、点击、滑动、输入、截屏、屏幕、界面、应用、设置、操作、看看、状态、通知、任务等）；
  - 没有点名其他服务或电脑（飞书、企微、邮件、邮箱、文档、表格、代码、仓库、浏览器、网页、桌面、电脑、日历、日程、待办、笔记、数据库、上传、下载、备份）。
- `declaredAllowedTools(task)`：
  - 显式 `allowed_tools` 非空数组 → 原样返回，优先级最高；
  - 显式空数组 → 返回 null（维持「不限制」旧语义）；
  - 没声明且 `isPhoneFocusedTask` 为真 → 返回 `["phone", "phone_task"]`；
  - 其余 → null（旧行为不变）。
- 调用方不用改：`local-worker.ts` 的工具表裁剪和 `hand.ts` 的手壳二次拦截都读同一个函数；手机定向任务既只把两只手交给模型，模型硬调别的工具也会被拒。

边界：
- 「把手机截图发飞书」「把手机照片传到电脑」因为点名了其他服务，不会被收窄。
- 「帮我打开微信」没提手机，维持原行为。
- 显式声明了 `allowed_tools` 的任务完全按声明走。

### 1.3 charlie：`phone_task run` 终态摘要不再催跟进

文件：`build/dot-core/src/hands/phone-task.ts`

- `formatPhoneTaskSummary("run", obj)`：当 `status` 是 `done / failed / cancelled` 时，不再追加「接下来用 phone_task status/wait 跟进；需要回答时用 answer。」；`starting/running/queued/waiting_for_answer/waiting_on_phone/paused` 仍保留这句。
- 目的：少让工人多调一次 `status/wait`，也少一轮约 11k input tokens 的模型调用。

测试：
- `task-declared.test.ts`：分类正反例、显式声明优先、空数组不限制、跨服务不收窄。
- `task-tools.test.ts`：手机定向任务的工具表只剩 `phone`、`phone_task`，系统提示词同步收窄；点名飞书的跨服务任务仍保留 phone_task/feishu/files。
- `phone-task.test.ts`：终态 run 摘要不再提示跟进，运行中仍提示。

## 2. 落地方案

### 2.1 代码落点

- charlie（`C:/Users/user/Documents/研究/dot`）：
  - `build/dot-core/src/task-declared.ts`
  - `build/dot-core/src/hands/phone-task.ts`
  - `build/dot-core/src/task-declared.test.ts`
  - `build/dot-core/src/dispatch/task-tools.test.ts`
  - `build/dot-core/src/hands/phone-task.test.ts`
  - 文档：本文件、评估文档、验收文档。
- 言出 APK（`C:/Users/user/Documents/研究/dot/allbot-src/mobile`）：
  - `core/src/main/kotlin/com/wangzan101/mika/core/agent/LocalCommands.kt`
  - `core/src/test/kotlin/com/wangzan101/mika/core/agent/LocalCommandsTest.kt`
  - 构建副本 `C:/mika-copy` 已同步同一份改动用于 Gradle 构建。

### 2.2 上线前验证顺序

1. charlie 定向测试：`task-declared.test.ts`、`task-tools.test.ts`、`phone-task.test.ts`。
2. charlie 类型检查：`node build/tools/run-tests.mjs --tsc`。
3. charlie 全量测试：`node build/tools/run-tests.mjs`。
4. 言出 APK 定向测试：
   `cd C:/mika-copy && JAVA_HOME=C:/Users/user/.jdks/jdk-17.0.21+9 cmd //c "gradlew.bat :core:test --tests com.wangzan101.mika.core.agent.LocalCommandsTest"`
5. 言出 APK 构建：
   `cd C:/mika-copy && JAVA_HOME=C:/Users/user/.jdks/jdk-17.0.21+9 cmd //c "gradlew.bat :app:assembleDebug"`
   产物：`C:/mika-copy/app/build/outputs/apk/debug/app-debug.apk`。
6. 模拟器冒烟（`emulator-5554` 已连接）：
   - `adb install -r app-debug.apk`；
   - 启动 App，确认不崩；
   - 如模拟器可连 MCP/任务入口，用「打开系统设置页面」跑一条任务，记录步数/耗时；连不上就把模拟器结果标为未验，不冒充真机验证。
7. 线上服务与真机：
   - 不自动重启网关、不自动改 `~/.allbot` 配置、不自动装真机；
   - 用户要求上线时再按顺序：charlie 提交 → `reload-request.json` 等 keeper 重载 → 真机装 APK → 用测试意图跑 3 次「打开系统设置页面」对比步数和耗时。

### 2.3 回滚

- charlie：回退上述 5 个源码/测试文件的改动即可；没有数据库迁移、没有配置变更。
- APK：回装 0.1.6 旧包；`LocalCommands` 新逻辑失败会回退模型，不会阻断正常任务。

### 2.4 风险与边界

- 别名/清洗只做精确匹配，宁可交还模型也不猜 App。
- 自动收窄工具面只在任务明确只做手机操作时生效；显式声明和跨服务任务不受影响。
- 不改 `phone_task` 写动作的 4 档 always 审批；手机上付款/确认/交接本人仍留在手机上。
- 没有做线上实测的 token 节省，验收文档会分开写「已验证」和「未验证」。
