# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.2] - 2026-12-07

回应社区插件审核意见，并把发版搬到 CI。功能无变化。

### 新增

- **构建溯源**：新增 `.github/workflows/release.yml`，打 tag 即发版。工作流跑完类型检查与
  测试后，用 `actions/attest-build-provenance` 为三个资产签署构建溯源证明，
  任何人都可以 `gh attestation verify main.js --repo xueron/ima-to-obsidian` 确认资产确实
  由该 tag 的源码构建，而不是手工塞进 Release 的文件。同时校验 tag 与 `manifest.json`
  的 `version` 一致，不一致直接失败。
- **CI**：新增 `.github/workflows/ci.yml`，`push`/`pull_request` 上跑
  `pnpm install --frozen-lockfile` → `typecheck` → `test` → `build`，并核对产物是压缩过的
  bundle（无 `sourceMappingURL` 残留）。
- 工作流里显式钉住 `pnpm@12.23.0`。没有改用 `package.json` 的 `packageManager` 字段——
  那会让 pnpm 12 把 pnpm 自身当作依赖写进 `pnpm-lock.yaml`，凭空多出 177 行。

### 修复

- `ImaSettingTab.normalizeControlValue` 的 `syncDeleteMode` 分支：`String(value) as SyncDeleteMode`
  的断言是多余的（`String()` 的返回值 TypeScript 本来就接受），且会把下拉框以外的任意
  字符串直接写进设置。改为显式收窄到 `'delete' | 'mark-deleted' | 'keep'`，未知值回落到最
  保守的 `keep`，避免引擎收到不认识的模式。

## [1.0.1] - 2026-12-07

面向 Obsidian 社区插件审核的修正版。功能无变化，只处理规范问题。

### 变更

- **设置页改用声明式 API**：`ImaSettingTab` 从 `display()` 改为 `getSettingDefinitions()`，
  设置项因此可以进 Obsidian 的全局设置搜索。`manifest.json` 的 `minAppVersion` 相应由
  `1.4.0` 提到 `1.13.0`。控制项的值经 `getControlValue` / `setControlValue` 读写，
  密码框与按钮继续用 `render` 兜底。注意 `setControlValue` 之后不能手动调 `update()`，
  否则会与框架自身的重渲染叠加成递归。
- 移除未使用的 `uiLanguage` 字段（声明式设置页没有实现语言切换，字段留着只会误导）。
- `ConfirmModal` 的 `.setWarning()` 改为 `.setDestructive()`，符合 1.13 的按钮语义。
- 状态栏的 `cursor: pointer` 从内联样式移进 `styles.css`；`SvgSpan` 等元素改用
  `createSpan()` 等 Obsidian DOM 助手，不再用 `createEl('span')`。
- `vault.delete()` 改为 `fileManager.trashFile()`，遵循用户配置的删除行为
  （移到系统废纸篓 / Obsidian 回收站）。
- 移除未使用的 `builtin-modules` 依赖，构建脚本改用 `node:module` 的 `builtinModules`。
- `main.js` 不再入库，改为 `.gitignore` + Release 资产。仓库里只保留源码，
  diff 中不再出现几万行 bundle。安装文档相应拆成「从 Release 安装」与「从源码构建」两档。
- **修复 `pnpm install` 失败**：pnpm 12 默认不执行依赖的安装脚本，直接以
  `ERR_PNPM_IGNORED_BUILDS` 退出，而 esbuild 必须跑安装脚本才有二进制。`pnpm-workspace.yaml`
  里加了 `allowBuilds: { esbuild: true }`（pnpm 12 的写法），并保留 `onlyBuiltDependencies`
  以兼容 pnpm 9/10。之前只有 `onlyBuiltDependencies`，在新版 pnpm 上装不动。
- `package.json` 补齐 `author`、`repository`、`homepage`、`bugs` 元数据。

### 修复

- README 增加英文段说明与 Release 安装路径，满足社区插件的英文描述要求。
- `docs/architecture.md` 里「为什么设置页不用声明式 API」一节已与新实现对齐；
  同时补上 `SettingGroupItem` 的类型约束（`items` 用 `SettingDefinitionItem[]` 会 TS2322）。

## [1.0.0] - 2026-12-07

面向 Obsidian 社区插件的首个正式发布。功能与下节的 0.1.0 相同，主要变更是标识符：

### 变更

- 插件 ID 由 `ima-to-obsidian` 改为 `ima-notes-sync`，名称由 `IMA to Obsidian` 改为
  `IMA Notes Sync`。旧标识含 "obsidian" 字样，违反 Obsidian manifest 规范而无法提交社区，
  详见 [manifest 文档](https://docs.obsidian.md/manifest)。
- 描述改为英文、动词开头、以句号结尾，便于在社区目录中展示。
- 补全 `authorUrl`。

> 从 0.1.0 升级：把 `.obsidian/plugins/ima-to-obsidian/` 目录连同其中的 `data.json`
> 与 `sync-state.json` 一起重命名为 `ima-notes-sync`，即可保留原有凭据与去重状态。

## [0.1.0] - 2026-12-07

首个可用版本。针对 `ima-sync` 暴露的三个问题重写实现。

### 新增

- **实时同步状态**：状态栏常驻「阶段 + 进度 + 当前笔记 + 所属笔记本」，同步期间图标旋转；
  同步结束弹出报告弹窗，展示新建 / 更新 / 未变 / 失败 / 跳过 / 删除 / 图片七项计数，
  以及带原因的失败与跳过明细。支持随时中断。
- **按笔记本分目录**：笔记落到 `IMA/Notes/<笔记本名>/`，未分类笔记单独进 `未分类/`，
  可通过 `splitByNotebook` 关闭（关闭后全部平铺）。
- **稳定去重**：`sync-state.json` 记录每篇笔记的实际落盘路径；状态丢失时回退读取
  frontmatter 的 `ima_note_id`；两者都失败才按标题新建。文件名不含时间戳或 ID 后缀。
- **图片本地化**：用 `media_id` 调 `openapi/wiki/v1/get_media_info` 换取实时重签的下载地址，
  下载到附件目录并把正文改写为 `![[...]]`。IMA 内嵌的 COS 链接带过期签名，不本地化会失效。
- **未分类笔记开关**：`folder_id` 为空的笔记不属于任何笔记本，无法通过「勾选笔记本」筛选，
  单独提供开关（默认开启）避免整批漏同步。
- **限频熔断**：连续 3 篇因限频失败即中止本轮，已同步部分全部保留；
  识别「今日额度耗尽」型错误后立刻失败，不做无意义退避。
- **增量续传**：状态表保证中断后下次只拉未同步的笔记，不会从头再来。
- **可配置**：同步根目录、笔记/附件子目录名、自动同步间隔、启动时同步、
  云端删除策略（保留 / 标记 / 删除）、内容未变跳过写入。
- **移动端兼容**：无状态栏的设备上状态栏渲染整体降级为空操作，同步功能不受影响。

### 已知限制

- `get_doc_content` 受 IMA 侧调用配额限制，大规模笔记库需要分多次同步完成。
- 部分早期笔记的图片 URL 不带 `media_id`，无法换取新签名，只能保留外链（会随时间失效）。
