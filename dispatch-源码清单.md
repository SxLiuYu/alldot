# build/dot-core/src/dispatch 源码目录清点

- 目标目录：`C:/Users/user/Documents/研究/dot/build/dot-core/src/dispatch`
- 目录状态：存在
- 顶层条目总数：25，全部为 `.ts` 后缀文件
- 子目录：无（仅一层，无嵌套目录）
- 清点方式：只列目录项，未打开任何文件内容，未修改任何被清点文件

## 一、顶层 .ts 文件清单（按文件名升序）

| 序号 | 文件名 | 类别 |
| --- | --- | --- |
| 1 | after-settle.test.ts | 测试 |
| 2 | after-settle.ts | 源码 |
| 3 | agenda-finalize.test.ts | 测试 |
| 4 | agenda-resume-multi.test.ts | 测试 |
| 5 | agenda-resume.test.ts | 测试 |
| 6 | agenda-route.test.ts | 测试 |
| 7 | background-agent.test.ts | 测试 |
| 8 | background-agent.ts | 源码 |
| 9 | background-queue.test.ts | 测试 |
| 10 | background-queue.ts | 源码 |
| 11 | dispatch.test.ts | 测试 |
| 12 | hand-routing.test.ts | 测试 |
| 13 | index.ts | 源码 |
| 14 | local-worker.test.ts | 测试 |
| 15 | local-worker.ts | 源码 |
| 16 | prompt-routing.test.ts | 测试 |
| 17 | prompt.ts | 源码 |
| 18 | resume.test.ts | 测试 |
| 19 | resume.ts | 源码 |
| 20 | scheduler.ts | 源码 |
| 21 | settle.ts | 源码 |
| 22 | types.ts | 源码 |
| 23 | ws-runtime.ts | 源码 |
| 24 | zcode-delegate.test.ts | 测试 |
| 25 | zcode-foreman.ts | 源码 |

排序规则：ASCII 升序（`-` < `.`），因此 `after-settle.test.ts` 排在 `after-settle.ts` 之前。

## 二、非 .ts 后缀文件

无。目录内所有条目均为 `.ts` 结尾，不存在 `.tsx`、`.js`、`.json`、`.md` 等其他后缀文件。

## 三、子目录

无子目录。目录为扁平结构，无需展开。

## 四、文件构成统计

| 类别 | 数量 |
| --- | --- |
| `.test.ts` 测试文件 | 13 |
| 非测试源码文件 | 12 |
| 合计 | 25 |

非测试源码文件共 12 个：after-settle.ts、background-agent.ts、background-queue.ts、index.ts、local-worker.ts、prompt.ts、resume.ts、scheduler.ts、settle.ts、types.ts、ws-runtime.ts、zcode-foreman.ts。

测试文件共 13 个：after-settle.test.ts、agenda-finalize.test.ts、agenda-resume-multi.test.ts、agenda-resume.test.ts、agenda-route.test.ts、background-agent.test.ts、background-queue.test.ts、dispatch.test.ts、hand-routing.test.ts、local-worker.test.ts、prompt-routing.test.ts、resume.test.ts、zcode-delegate.test.ts。

## 五、测试文件与源码的配对情况

以下四组互不重叠，合计 5×2 + 2 + 7 + 6 = 25，与第一节清单一致。

### 5.1 文件名完全对齐的配对（5 组，10 个文件）

- after-settle.ts ↔ after-settle.test.ts
- background-agent.ts ↔ background-agent.test.ts
- background-queue.ts ↔ background-queue.test.ts
- local-worker.ts ↔ local-worker.test.ts
- resume.ts ↔ resume.test.ts

### 5.2 前缀相近但文件名不完全对齐（1 组，2 个文件）

- prompt.ts ↔ prompt-routing.test.ts

### 5.3 仅有测试、无对应源码文件（7 个）

- agenda-finalize.test.ts
- agenda-resume-multi.test.ts
- agenda-resume.test.ts
- agenda-route.test.ts
- dispatch.test.ts
- hand-routing.test.ts
- zcode-delegate.test.ts

### 5.4 仅有源码、无对应测试文件（6 个）

- index.ts
- scheduler.ts
- settle.ts
- types.ts
- ws-runtime.ts
- zcode-foreman.ts

说明：以上归类只依据文件名推断，未读取任何文件内容，因此不构成对模块职责、导出结构或依赖关系的结论。

## 六、备注

- `agenda-*` 系列 4 个文件全部为测试文件，目录内没有对应的 `agenda-*.ts` 源码文件；这些测试的落点可能在目录外，本清单未做追踪。
- `zcode-delegate.test.ts` 无同名源码文件，而 `zcode-foreman.ts` 无同名测试文件，二者命名不成对。
- 目录内 `dispatch.test.ts` 存在但无 `dispatch.ts`，入口逻辑疑在 `index.ts`，此为按命名推断，未经验证。
- 若需确认配对关系、入口文件或导出结构，需进一步读取文件内容，本清单未涉及。
- 本文件为清点结果说明，写在仓库根目录，未向 `src/dispatch` 写入任何内容，也未改动被清点目录中的任何文件。
