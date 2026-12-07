# IMA to Obsidian

把 IMA（腾讯 ima.copilot）的笔记同步进 Obsidian。

这个插件是对旧版 `ima-sync` 的重写，起因是旧版有三个难以忽视的问题：同步状态完全不可见、笔记会被重复同步、同步回来不区分笔记本。本项目的设计目标就是把这三件事做对。

[![GitHub](https://img.shields.io/badge/GitHub-xueron%2Fima--to--obsidian-blue)](https://github.com/xueron/ima-to-obsidian)

---

## 三个问题与对应解法

| 旧版问题 | 本项目的做法 |
| --- | --- |
| **看不到同步状态** | 状态栏常驻显示「阶段 + 进度 + 当前笔记 + 所属笔记本」，同步中图标旋转；结束后弹报告，给七项计数和失败原因清单；随时可中断 |
| **同步的笔记重复** | 双重身份定位：状态表记住每篇的确切落盘路径，状态丢失时回退读 frontmatter 的 `ima_note_id`。文件名只用标题，不带时间戳或 ID 后缀 |
| **不区分笔记本** | 按 `note_ext_info.folder_name` 分目录：`IMA/Notes/<笔记本名>/<标题>.md`，未分类笔记进 `未分类/` |

## 功能

- **实时进度**：状态栏 + 完成报告，失败原因直接可见，不用翻开发者控制台
- **幂等同步**：同篇笔记永远落到同一路径，反复同步不会产生副本
- **按笔记本分目录**：可开关，关闭后全部平铺
- **图片本地化**：远程图下载到本地并改写为 wikilink，彻底摆脱链接过期
- **保留真实时间**：`created` 取自 IMA 的创建时间，而不是同步当天，时间线可用
- **增量同步**：内容未变则跳过写入；中断后从断点续传
- **限频保护**：连续限频自动熔断，避免把当日配额烧光
- **安全删除**：云端列表异常为空时拒绝执行删除，防止误删本地库

## 安装

### 手动安装（当前推荐）

```bash
git clone https://github.com/xueron/ima-to-obsidian.git
cd ima-to-obsidian
pnpm install
pnpm build
```

把 `main.js`、`manifest.json`、`styles.css` 三个文件复制到：

```
<你的 vault>/.obsidian/plugins/ima-to-obsidian/
```

然后在 Obsidian 的 **设置 → 第三方插件** 中启用「IMA to Obsidian」。

> Obsidian 的插件列表在启动时读取，装好后需要重启 Obsidian 才能看到。

### 配置凭据

在 **设置 → IMA to Obsidian** 中填入：

| 字段 | 说明 |
| --- | --- |
| Client ID | IMA 客户端 → 设置 → Claw 中获取 |
| API Key | 与 Client ID 配对使用 |

填完点「测试」验证连通性，成功后会读回笔记本列表，可在下方逐项勾选要同步的笔记本。

> 凭据保存在插件目录的 `data.json`，只存在本地，不会上传到任何地方。
> 该文件已被 `.gitignore` 排除。

## 目录结构

```
IMA/
├── Notes/
│   ├── 会议纪要/          ← 按 IMA 笔记本分目录
│   ├── 工作日记/
│   └── 未分类/            ← folder_id 为空的笔记
└── Attachments/          ← 图片等附件
```

笔记文件带这样的 frontmatter：

```yaml
---
ima_note_id: "7535550814777165"
ima_folder_id: "abc123"
ima_folder_name: 会议纪要
created: 2026-01-15
modified: 2026-03-02T08:30:00.000Z
ima_modify_time: 1772460000000
tags:
  - ima
ima_synced_at: 2026-12-07T10:02:11.000Z
---
```

`ima_note_id` 是去重的身份标识，**不要删除这一行**，否则状态表丢失后插件认不出这个文件。

## 配置项

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| 同步根目录 | `IMA` | 所有同步内容的父目录（相对 vault） |
| 按笔记本分文件夹 | 开 | 关闭后笔记全部平铺在 `Notes/` 下 |
| 同步「未分类」笔记 | 开 | `folder_id` 为空的笔记无法通过勾选笔记本筛到，关掉会漏同步 |
| 下载图片到本地 | 开 | 关闭后正文保留远程链接，链接会过期 |
| 内容未变则跳过写入 | 开 | 减少不必要的磁盘写入与同步冲突 |
| 云端删除时 | 保留 | 可选：保留本地 / 标记 `ima_deleted` / 删除文件 |
| 自动同步间隔 | 0（关） | 单位分钟 |
| 启动后自动同步 | 关 | Obsidian 启动 5 秒后触发一次 |
| 调试日志 | 关 | 输出到开发者控制台 |

## 命令与入口

| 入口 | 说明 |
| --- | --- |
| 左侧功能区的同步图标 | 立即同步 |
| 状态栏「IMA …」 | 点击查看上次同步报告 |
| 命令：IMA to Obsidian: 立即同步 | 立即同步 |
| 命令：IMA to Obsidian: 取消同步 | 中断当前同步（已完成的保留） |
| 命令：IMA to Obsidian: 查看上次同步报告 | 重开报告弹窗 |

## 关于限频

`get_doc_content`（读取正文）有严格的调用配额，是同步大型笔记库的主要瓶颈。实测特征：

- 连续请求无论间隔 0.5s ~ 15s 都可能返回 `200005 请求超量，请明日再试`
- 而 `list_notebook`、`list_note`、`get_media_info` 几乎不受影响
- 表现更像**令牌桶接近枯竭**，而不是普通 QPS 限制

插件因此做了三层处理：

1. **串行 + 最小间隔**：所有请求排队执行，不并发
2. **熔断**：连续 3 篇限频即中止本轮
3. **增量续传**：状态表记住已同步的笔记，下次只拉没同步过的

遇到「请明日再试」时不会长时间傻等，而是直接停下提示。所以几百篇的笔记库需要分几天拉完，但每次点同步都有稳定进展。

## 常见问题

**同步后出现了重复文件？**
检查是否有另一份 frontmatter 缺 `ima_note_id` 的旧文件。插件靠这个字段认身份，缺失就会被当成新笔记。可以删掉旧文件后重新同步，或手动补上 `ima_note_id`。

**图片打不开 / 显示破图？**
确认「下载图片到本地」是开启的。旧链接带签名会过期，只有开启后才会换成实时重签的地址并下载到本地。

**同步很慢 / 中途停了？**
见上文「关于限频」。中断后已同步的部分会保留，再次同步会接着拉。

**换电脑后所有笔记都变「新建」？**
`sync-state.json` 在插件目录下，不随 vault 同步时就会丢失。此时插件会回退读 `ima_note_id` 找回身份，只要这个字段在，仍不会产生副本。

**移动端状态栏看不到进度？**
Obsidian 移动端没有状态栏，插件在移动端会自动跳过状态栏渲染，同步功能本身正常。

## 开发

```bash
pnpm install
pnpm dev        # watch 构建
pnpm typecheck  # 类型检查
pnpm test       # 引擎 + 限频 + 端到端接线测试
pnpm build      # 生产构建
node smoke.mjs  # 打真实 IMA API 的只读冒烟测试（会消耗少量调用额度）
```

测试共 18 个用例，把三个原始问题写成了可断言的行为：

```
tests/engine.test.ts      分目录 / 不产生副本 / 标题冲突 / 改名原地更新 / 进度自洽
tests/ratelimit.test.ts   连续限频熔断 / 中断保留进度 / 无权限不误熔断
tests/plugin.e2e.test.ts  加载插件 / 完整一轮 / 跨重启 / 缺凭据 / 移动端降级
```

测试通过 esbuild 把 `tests/mock-obsidian.ts` 别名成 `obsidian` 模块，在 Node 里跑真实插件代码。
所以 `plugin.e2e.test.ts` 走的是完整的 `onload()` + `triggerSync()` 路径，不是只测引擎。

更多文档见 [`docs/`](docs/)：

- [架构说明](docs/architecture.md) — 模块划分与数据流
- [同步设计](docs/sync-design.md) — 去重与分目录的具体判定逻辑
- [IMA API 实测笔记](docs/ima-api-notes.md) — 接口行为、错误码、坑
- [排错指南](docs/troubleshooting.md)

## 许可

[MIT](LICENSE)
