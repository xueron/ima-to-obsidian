# 架构说明

## 分层

```
src/
├── main.ts                 插件生命周期、持久化、命令与调度
├── settings.ts             设置与同步状态的数据结构 + 默认值
├── api/
│   ├── client.ts           IMA OpenAPI 客户端（串行队列、节流、重试、错误归一）
│   └── types.ts            响应类型与错误码集合
├── sync/
│   ├── engine.ts           五阶段同步流程（核心）
│   ├── render.ts           笔记 → frontmatter + 正文
│   ├── images.ts           远程图片 → 本地附件
│   └── types.ts            进度与结果的数据结构
├── ui/
│   ├── StatusBarIndicator.ts   状态栏进度
│   ├── SyncReportModal.ts      同步完成报告
│   ├── ImaSettingTab.ts        设置页
│   └── ConfirmModal.ts         通用确认弹窗
└── utils/
    └── path.ts             文件名清洗、路径拼接、哈希
```

各层的依赖方向是单向的：`ui` → `sync` → `api`，`utils` 被各层共用。`sync/engine.ts` 不认识任何 UI 类型，只通过 `onProgress` 回调和 `SyncProgress` 数据结构向外报告，所以引擎可以脱离 Obsidian 在 Node 里测试。

## 数据流

```
        ┌──────────────┐
        │  IMA OpenAPI │
        └──────┬───────┘
               │ HTTPS（串行队列 + 节流）
        ┌──────▼───────┐
        │  ImaClient   │  错误归一为 ImaApiError(code, retryable)
        └──────┬───────┘
               │ ImaNote[]
        ┌──────▼───────┐
        │  SyncEngine  │  folderName → 目录；noteId → 路径；正文 → 渲染
        └──┬────┬──────┘
           │    │
   onProgress  │ vault 写入
           │    │
   ┌───────▼─┐ ┌▼──────────────┐
   │ 状态栏   │ │ 笔记 .md 文件  │
   │ 报告弹窗 │ │ 附件图片       │
   └─────────┘ └───────────────┘
```

## 持久化的两份数据

设置和同步状态**刻意分开存**：

| 文件 | 内容 | 写入时机 |
| --- | --- | --- |
| `data.json` | `ImaSyncSettings`（凭据、路径、开关） | 用户在设置页改动时 |
| `sync-state.json` | `SyncState`（每篇笔记的落盘路径、指纹、图片缓存） | 同步过程中，合批 1.5s 写一次 |

如果两者合并成一个文件，同步 500 篇笔记就会触发 500 次全量写设置，既慢又容易在崩溃时把用户设置写坏。分开之后，状态文件可以在同步中高频更新，设置文件只在用户操作时改动。

状态写入还做了**合批**：`scheduleStateWrite()` 在第一次调用时起一个 1.5 秒的定时器，期间的所有调用都直接返回，定时器到期才真正落盘。同步结束后在 `finally` 里强制写一次，保证最终一致。

## 五阶段同步流程

`SyncEngine.run()` 的顺序：

| 阶段 | 动作 | 进度上报 |
| --- | --- | --- |
| `folders` | `list_notebook` 取笔记本列表，决定要同步哪些 | 「读取笔记本列表」 |
| `listing` | `list_note` 翻页取全量笔记 | 「已获取 N 篇」逐页更新 |
| `notes` | 逐篇拉正文、处理图片、渲染、写文件 | 每篇更新 `done/total` 与标题 |
| `writing` | 单篇写盘前后的子阶段 | 当前笔记标题 |
| `done` | 处理云端删除、落盘状态、上报摘要 | 「同步完成」 |

每篇处理完都会调用 `persistState()`（实际是合批的），所以中途崩溃或被中断时，已完成的笔记不会在下次同步时重拉。

## 中断与熔断的区别

两者都会提前结束本轮，但语义不同：

- **中断**（用户主动）：`abortController.abort()`，`result.cancelled = true`，当前笔记的请求被 reject，`phase` 记为 `cancelled`。剩余笔记**不计入任何计数**。
- **熔断**（限频自动）：`pausedForRateLimit = true`，剩余笔记逐条记为 `skipped`，`phase` 仍是 `done`，并在报告里给出专门的提示文案。

分这两种是因为用户想知道「是我打断的」还是「被限频挡住的」，后续该做什么完全不同。

## 为什么设置页不用声明式 API

Obsidian 1.13 引入了 `getSettingDefinitions()`，返回声明式定义后框架自动渲染并索引到全局设置搜索。但它的 `setControlValue` 在 Promise resolve 后会**自动重新渲染整个定义树**，如果控件内部再用 `render` 命令式地维护动态列表（比如笔记本勾选列表），两者叠加会递归重建，表现为设置页卡死。

本项目有动态的笔记本列表和需要即时生效的语言依赖，所以选择经典 `display()` 命令式渲染。代价是设置项不进全局搜索，取舍上更偏向稳定。

## 移动端

`manifest.json` 声明 `isDesktopOnly: false`，但 Obsidian 移动端**没有状态栏**，`addStatusBarItem()` 在移动端不可用。如果直接调用，`onload()` 会抛错，整个插件装不上。

`StatusBarIndicator` 因此在构造时判断 `Platform.isMobileApp`，拿不到元素就把 `el` 置为 `null`，后续所有渲染方法直接 return。同步、报告弹窗、设置页在移动端都正常。这条路径有专门的测试用例覆盖（`tests/plugin.e2e.test.ts` 的「移动端」用例）。
