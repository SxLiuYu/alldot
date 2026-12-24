# 参与开发

Charlie 是一个本机运行的个人 AI 助手（allbot + ds-bot + ZCode 引擎合成）。仓库是 MIT 许可。

## 环境要求

- Windows 10/11（桌面手、计划任务、注册表等依赖 Windows）
- Node.js 24+（账本用 `node:sqlite`，本机实测 24.13.0；22 的实验版 API 不同）
- 测试覆盖 ledger / 闸门 / 命令手 / 工人循环等，不连真实模型池

## 开发循环

```bash
npm ci               # 首次：装类型检查依赖（版本由 package-lock.json 固定）

# 全量测试（约 1 分钟）
npm test

# 只跑某一类
node build/tools/run-tests.mjs --only exec
node build/tools/run-tests.mjs --only ledger

# 类型检查（0 error 才能提交）
npm run typecheck
```

测试 runner 在 `build/tools/run-tests.mjs`，会自动隔离 HOME，不会碰你本机的 `~/.allbot`。

## 目录结构

- `build/dot-core/` —— 核心：工人循环、六档闸门、账本、契约、桥
- `build/tools/` —— 派发器、安装脚本、看门狗
- `build/dot-bridge/` —— 独立桥服务
- `build/ui/` —— C# WinForms + WebView2 界面（源码在，exe 需自行编译）
- `build/patches/ds-bot/` —— ds-bot 本机补丁（**本机专用，不可照搬**）
- `docs/` —— 设计文档、实测记录

## 修改约定

1. 改文件前先读。工具对「未读就写」会报错。
2. 行为改动必须有测试。枝干逻辑（闸门、契约、账本）尤其要钉住回归。
3. 不把本机绝对路径、token、webhook 写进代码。路径用 `homedir()` / `env` 算。
4. 提交信息写清「改了什么、为什么」，中文即可。

## 提交流程

```bash
git checkout -b feat/你的分支
# 改动 + 测试
node build/tools/run-tests.mjs && node build/tools/run-tests.mjs --tsc
git commit -m "feat: 说明"
git push origin feat/你的分支
```

然后在 GitHub 开 PR。PR 描述里写清改动范围、测试结果、是否影响安装/账本。

## 安全边界

- 第 5/6 档（身份、钱、危险操作）要人确认；唯一例外是用户 2026-12-16 定的模型审批员：`approvals.model_judge_enabled` 打开时，只靠关键词命中的 `dangerous`（第 6 档）/`identity_money`（第 5 档）交模型判断（`src/gate/model-judge.ts` + `src/hands/hand.ts` 的 `applyModelJudge`）。同一套口径下还有三类也交模型：规则判不清的第 4 档 `ask`（`browser_submit`/`git_push`/`git_destructive` 除外，它们永远请用户）、跑代码但拍不了逐文件快照的 exec/bash 第 2 档、以及第 1 档只读命令碰到用户个人目录（Documents/Desktop/Downloads/Pictures/Videos/Music/OneDrive/桌面/文档/下载/图片/音乐/视频 或家目录）。凭据文件、dot 自己的配置与账本、受保护程序仍直接拒、不交模型；敏感数据、调用方点名必批的动作、手自己声明 `approvalPolicy` 的动作照旧请用户；exec/bash 的命令或它运行的脚本命中对外发送、改系统特征、或脚本超过 256KB 没读全时，模型同意也改请用户（代码兜底）。闸门的硬边界拒绝（凭据、dot 自己、受保护程序、DENY 名单）直接让任务失败、不改可恢复；可恢复的拒绝（Sentinel、任务工具白名单、bad_action 等）回给模型换做法，同一错误连续 5 次停下问人。
- 只读命令里出现 `post`/`delete`/`token` 等词不应误判危险，相关回归测试在 `gate/gate.test.ts`。引号内且含中文的参数按备注看，不参与关键词匹配（`gate/quoted-note.test.ts`）；真实命令式的危险写法（`Remove-Item`/`rm -`/`os.remove` 等）另有强特征兜底。
- 命令手不经过 shell，通配符与管道是显式实现的子集，不要引入任意 shell 执行。例外：`hands/bash.ts`（2026-12-15 用户要求引入的 FreeHand 风格 bash 手）在工作区里用 `bash -lc` 执行完整命令，仍走 runHandShell 七步壳、规则闸门与审批；再加别的 shell 类手前先改这一条。
