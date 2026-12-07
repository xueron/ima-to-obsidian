# 同步设计

本文说明两件最容易出错的事：**一篇笔记该落到哪个路径**，以及**怎么保证它不会变成两份**。

## 一、目录怎么定

`SyncEngine.targetDir(folderName)`：

```ts
const base = joinPath(settings.syncRootPath, settings.notesFolderName);  // IMA/Notes
if (!settings.splitByNotebook) return base;
return joinPath(base, sanitizeFilename(folderName));                     // IMA/Notes/会议纪要
```

`folderName` 来自 `note.note_ext_info.folder_name`，`list_note` 一次返回就带着，**不需要额外请求**去查笔记本名称。

`folder_name` 为空时统一归到 `未分类`。这一点和「未分类笔记」开关是两件事，容易混淆：

| 情况 | `folder_id` | `folder_name` | 是否同步 | 落到哪 |
| --- | --- | --- | --- | --- |
| 普通笔记本里的笔记 | 有 | 有 | 看勾选 | `Notes/<笔记本名>/` |
| 未分类笔记 | 空 | 空 | 看 `syncUncategorized` 开关 | `Notes/未分类/` |

**为什么未分类要单独开关**：过滤逻辑原本是「只同步勾选了 `folder_id` 的笔记本」，而未分类笔记的 `folder_id` 是空串，永远不在勾选集合里，于是会被整批静默丢掉。本账号 472 篇里 118 篇属于这种情况。所以过滤时优先判断 `folder_id` 是否为空：

```ts
if (!folderId) return settings.syncUncategorized;
if (enabledFolderIds.size > 0) return enabledFolderIds.has(folderId);
return true;   // 一个都没勾选时视为「全部」，避免同步为空
```

文件名由 `sanitizeFilename()` 清洗：非法字符替成 `_`、去首尾点与空格、连续空白折叠、截断 120 字符、空则 `untitled`。

## 二、路径怎么定（去重的核心）

`resolveTargetPath(dir, note, existing)` 按三级顺序判定：

### 第一级：状态表

```ts
if (existing?.path && existing.path.startsWith(`${dir}/`) && !claimedPaths.has(existing.path)) {
  const occupant = await readNoteIdAt(existing.path);
  if (occupant === null || occupant === note.note_id) return existing.path;
}
```

直接复用 `sync-state.json` 里记录的上次路径。三个前置条件是必要的：

- `startsWith(dir)` — 笔记被移动到别的笔记本时，目录变了，要重算
- `!claimedPaths.has()` — 同一批里不能有两篇抢同一个文件
- `occupant` 校验 — 文件可能已被别的笔记占用（人工改名、状态陈旧），这时不能盲信

`occupant === null` 表示文件不存在或读不出 frontmatter，此时复用是安全的。

### 第二级：扫目录按 frontmatter 身份匹配

```ts
const byIdentity = await findByIdentity(dir, note.note_id);
```

遍历目标目录下的 `.md`，读 frontmatter 里的 `ima_note_id`，等于本篇 note_id 就复用。

这一级存在的意义是**状态丢失后的自愈**：用户重装插件、换电脑、手动删了 `sync-state.json`，只要笔记文件还在且 frontmatter 完整，就仍然认得出身份，不会重复创建。

### 第三级：按标题，冲突加序号

```ts
const base = sanitizeFilename(note.title || note.note_id);
for (let n = 1; n <= 50; n += 1) {
  const candidate = joinPath(dir, n === 1 ? `${base}.md` : `${base} ${n}.md`);
  if (claimedPaths.has(candidate)) continue;
  const occupant = await readNoteIdAt(candidate);
  if (occupant === null || occupant === note.note_id) return candidate;
}
```

标题相同但**笔记不同**时，第二个会落到 `标题 2.md`。判据始终是「这个文件名是否已被**别的** noteId 占用」，而不是「是否存在同名文件」。这样标题重复的笔记能共存，而同一篇笔记改名后仍能在第一/二级找到自己。

极端兜底：50 个序号都满了才退到 `标题 <note_id>.md`。

## 三、为什么不把 ID 放进文件名

旧实现为了避重名，把 docId 拼进文件名（`标题-74550516.md`）。这带来两个后果：

1. 标题不变但内部 ID 体系变动时，文件名变 → 下次同步认不出 → **新建副本**
2. 文件名里带着一串无意义数字，用户在文件树里几乎没法看

本项目的规则是「文件名只用标题」，身份完全交给 frontmatter 的 `ima_note_id` 和状态表。代价是标题重复时需要序号后缀，但那是个可控的、肉眼可读的冲突。

## 四、增量判定

写盘前有两道拦截：

**拦截一：时间戳 + 标题都没变**

```ts
if (settings.skipUnchanged && existing
    && existing.modifyTime === remoteModify
    && existing.title === note.title
    && existing.imagesLocalized !== false) {
  const stillThere = await adapter.exists(existing.path);
  if (stillThere) { result.unchanged += 1; return; }
}
```

这里**不发正文请求**，省下的正是最贵的 `get_doc_content` 配额。`imagesLocalized !== false` 这一条很关键：上次有图没下载成功时不能跳过，否则那些图永远补不回来。

**拦截二：正文指纹没变**

```ts
const hash = bodyFingerprint(stripFrontmatter(content));
if (settings.skipUnchanged && existing && existing.bodyHash === hash) { ... return; }
```

时间戳变了但正文实际没变（IMA 侧只改了元数据）时，避免无谓写盘。

## 五、云端删除的处理

`handleDeletions()` 有三档策略，另有两条保护：

```ts
if (remoteNotes.length === 0) {
  onDebug('云端返回 0 篇，跳过删除同步以防误删');
  return;
}
```

云端返回 0 篇几乎一定是异常（网络、鉴权、接口变更），此时执行删除会清空整个本地库。所以直接跳过。

另一种情况：状态表里有记录但文件已经不在了，直接删掉记录，不算一次「删除」操作。

| 策略 | 行为 |
| --- | --- |
| `keep`（默认） | 什么都不做，本地文件保留 |
| `mark-deleted` | 在 frontmatter 顶部插入 `ima_deleted: true` |
| `delete` | 删除本地文件并移除状态记录 |

默认选 `keep` 是因为同步工具的删除策略一旦出错代价太大，用户应该显式选择。

## 六、限频熔断

```ts
const RATE_LIMIT_BREAKER = 3;
```

单篇拉正文失败时：

- 是限频错误 → `consecutiveRateLimit += 1`，达到 3 就置 `pausedForRateLimit = true`
- 不是限频错误（如 210005 无权限）→ **重置计数**

第二条很重要：如果一篇别人分享的笔记读不了，就把计数清掉，否则「无权限 + 限频」交替出现时会一直触发不了熔断，或者反过来因为几篇无权限就误判成限频。

熔断后剩余笔记记为 `skipped`，不进 `failed`——它们没有失败，只是没轮到。

## 七、路径冲突的可复现性

`claimedPaths` 是本次运行的已占用路径集合。它保证了同一批笔记的处理结果**与顺序无关**：

- 笔记 A 先处理，拿到 `标题.md`
- 笔记 B 后处理，发现 `标题.md` 被 A 占了，落到 `标题 2.md`

反过来（B 先 A 后）结果也一样，只是谁拿 `标题.md` 会变。为了消除这个不确定性，`pending` 的顺序由 `list_note` 的返回顺序决定，插件不做二次排序——保持与云端一致的稳定顺序。

## 八、已知限制：换笔记本不迁移旧文件

如果笔记在 IMA 里从笔记本 A 挪到笔记本 B，状态表记录的路径是 `Notes/A/标题.md`，
而本次算出的目标是 `Notes/B/标题.md`。第一级判定里的 `startsWith(dir)` 会挡住这条记录
（旧路径不在新目录下），于是走到第三级按标题重新落盘——**旧的 `Notes/A/标题.md` 留在原地不动**。

结果是在 A 里有一份、B 里有一份。收件人看到的现象就是「笔记重复了」。

为什么不在检测到时直接删旧的：删除是不可逆的，而「同标题不同笔记」本身是允许的，
一旦判定出错就是在删用户数据。宁可留一份需要手动清理的副本。

正确的修法是 `vault.rename()`：在第一/二级命中时如果发现文件在别的目录，改用重命名迁移，
而不是新建。这需要额外确认目标路径没被别的 noteId 占用，属于还没做的事。

当前的手工处理：删掉旧目录里那一份，或者在设置里重置同步状态前先把旧文件清掉。
