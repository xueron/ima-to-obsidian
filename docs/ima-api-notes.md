# IMA OpenAPI 实测笔记

本文记录在本插件开发过程中**实际打真实接口验证过**的行为。这些结论多数在官方文档里写得不清楚或根本没写，却是实现能否跑通的关键。

> 测量时间：2026-12-07。接口行为可能随 IMA 更新变化，遇到不符请先跑 `node smoke.mjs` 复核。

## 通用约定

| 项 | 值 |
| --- | --- |
| Base URL | `https://ima.qq.com` |
| 方法 | `POST`，JSON body |
| 鉴权头 | `ima-openapi-clientid`、`ima-openapi-apikey` |
| 上下文头 | `ima-openapi-ctx: skill_version=...` |
| 响应信封 | `{ code, msg, data }` 或 `{ retcode, errmsg, data }` |

两个 API 族的信封字段不同：`note/v1` 用 `code`/`msg`，`wiki/v1` 历史上用 `retcode`/`errmsg`。客户端必须同时兼容，否则会漏判错误——只读 `code` 时，`wiki/v1` 的失败会被当成 `undefined !== 0` 之外的另一种情况处理，很容易误判成成功。

## 接口清单

### 1. `openapi/note/v1/list_notebook`

列出笔记本。

```json
{ "cursor": "", "limit": 20 }
```

响应 `data` 里笔记本数组可能叫 `note_folder_infos`，也可能叫 `note_book_list`，**两种都出现过**，必须都兼容：

```ts
const batch = data.note_folder_infos ?? data.note_book_list ?? [];
```

字段：

| 字段 | 说明 |
| --- | --- |
| `folder_id` | 笔记本 ID |
| `name` | 名称 |
| `note_number` | 笔记数，**是字符串不是数字**，要 `Number()` 转换 |
| `folder_type` | 0=用户自建 1=全部笔记 2=未分类 |
| `parent_folder_id` | 父笔记本 |

### 2. `openapi/note/v1/list_note`

列出笔记（跨笔记本，一次返回全量）。

```json
{ "cursor": "0", "limit": 20 }
```

**`cursor` 是数字 offset，不是不透明游标。** 这是踩过的坑：文档措辞像是普通游标，实际传 `''` 会一直返回第一页。正确的翻页方式是按已取条数递增：

```ts
let offset = 0;
for (;;) {
  const data = await call('openapi/note/v1/list_note', { cursor: String(offset), limit: 20 });
  const batch = data.note_book_list ?? [];
  // ... 收集
  if (data.is_end || batch.length === 0) break;
  offset += batch.length;   // ← 关键
}
```

笔记条目结构：

```json
{
  "note_id": "7535550814777165",
  "title": "标题",
  "create_time": "1767225600000",
  "modify_time": "1767312000000",
  "note_ext_info": {
    "folder_id": "abc123",
    "folder_name": "会议纪要"
  }
}
```

`note_ext_info.folder_name` 随列表一起返回，**不需要为每篇笔记单独查笔记本**，这是能低成本实现「按笔记本分目录」的前提。

`create_time` / `modify_time` 是毫秒时间戳字符串。

**未分类笔记的 `folder_id` 是空字符串**，且 `folder_name` 也为空。本账号实测 472 篇中 118 篇属于此类。

### 3. `openapi/note/v1/get_doc_content`

读取正文。

```json
{ "note_id": "7535550814777165", "target_content_format": 1 }
```

`target_content_format: 1` 返回 Markdown。响应 `data.content` 为字符串。

这是**配额最紧张的接口**，见下文「限频」。

### 4. `openapi/wiki/v1/get_media_info`

用 `media_id` 换取新鲜签名的媒体地址。

```json
{ "media_id": "..." }
```

响应：

```json
{
  "media_type": 1,
  "url_info": {
    "url": "https://...",
    "headers": { "...": "..." }
  }
}
```

`url_info.headers` 里的头在下载时必须一并携带，否则可能被拒。

## 分页上限：20

**两个列表接口的 `limit` 上限都是 20。** 超过会直接报错：

```
code=51  invalid ListNoteReq.Limit: value must be inside range (0, 20]
code=51  invalid ListNoteFolderReq.Limit: ...
```

这个错误**不可重试**、不是限频，属于参数校验失败。早期实现里写了 `limit: 50`，结果是插件一装上就全面失效，而 mock 测试完全测不出来——只有打真实接口才暴露。

客户端里把它固定成一个常量：

```ts
const PAGE_LIMIT = 20;
```

## 图片与签名过期

IMA 正文里的图片是腾讯 COS 的签名链接：

```
https://notebook.ima.myqcloud.com/...?t=xxxx&sign=...&media_id=...
```

`t` 是签名时间，**随笔记最后修改时间固化**。实测旧笔记的图片 100% 返回：

```
403  t info expired
```

也就是说，同步时不处理图片，等于把图全存成坏链。

**但图片并非永久失效。** 用 URL 里的 `media_id` 调 `openapi/wiki/v1/get_media_info` 可以换到实时重签的新地址（`t` 为调用时刻 +8 小时）。实测抽样 8 个已过期的旧图，8 个全部成功下载。

另一个接口 `export_media_for_ima_sandbox` 对这个场景返回 `220030 无权限`，不可用。

处理流程：

```ts
const mediaId = extractMediaId(url);           // 从 query 取 media_id
const { url, headers } = await getMediaInfo(mediaId);
const bytes = await fetchBinary(url, headers); // 带上 url_info.headers
await vault.adapter.writeBinary(localPath, bytes);
```

少量早期笔记的图片 URL 不带 `media_id`（裸 COS 路径），无法重签，只能尝试直接下载一次，失败就保留外链。这类图会随时间失效，属于已知限制。

## 错误码

| 码 | 含义 | 可重试 | 处理 |
| --- | --- | --- | --- |
| `0` | 成功 | — | — |
| `51` | 参数校验失败（如 limit 超限） | 否 | 修参数，不要重试 |
| `20004` | 鉴权失败 | 否 | 提示检查 Client ID / API Key |
| `200005` | 请求超量，请明日再试 | **视文案** | 见下 |
| `20002` | apiKey 超过最大限频 | 是 | 退避重试 |
| `110021` | 请求频控（知识库） | 是 | 退避重试 |
| `210005` | 非作者本人，无法读正文 | 否 | 记为该篇失败，不影响整轮 |
| `220030` | 无权限（部分导出接口） | 否 | 视为不可用 |

### `200005` 的两种性质

这是最需要区分的地方。同样是 `200005`，文案不同，处理方式完全相反：

| 文案 | 性质 | 正确做法 |
| --- | --- | --- |
| `请求超量` | 瞬时 QPS 超限 | 退避后重试，可能恢复 |
| `请求超量，请明日再试` | **当日额度耗尽** | 立刻失败，重试 100% 无效 |

后者的特征是文案里带「明日」「当天」等词。如果按前者处理，会白白耗掉 15s + 45s + 120s 三轮退避，最后仍然失败——同步 472 篇时这就是十几分钟的纯浪费。

实现上用一组模式识别：

```ts
export const HARD_QUOTA_MSG_PATTERNS = [/明日/, /当天/, /daily\s*(limit|quota)/i];
```

命中就不进退避循环，直接抛错并让引擎计入熔断。

## 限频是按接口算的，不是全局

这是实测出来的一个反直觉结论。在 `get_doc_content` 已经被限频的情况下，其它接口依然畅通：

| 接口 | 是否受限频影响 |
| --- | --- |
| `list_notebook` | 几乎不受影响 |
| `list_note` | 几乎不受影响 |
| `get_media_info` | 几乎不受影响 |
| `get_doc_content` | **严重受限** |

表现为 `get_doc_content` 有一个独立的、容量很小的令牌桶。在额度枯竭状态下，第一篇能成功（`code=0`，内容正常返回），紧接着第二、三篇立刻 `200005`。

对实现的影响：

1. 重试策略不能按「全局限频」设计，否则列表接口的偶发失败会放大成整轮熔断
2. 熔断只应该盯着 `get_doc_content` 的连续失败
3. 增量同步的价值极高——只有真正需要拉正文的笔记才消耗配额

## 请求间隔

实测把间隔从 0.5s 一路调到 15s，`get_doc_content` 的限频表现没有实质改善。说明这不是简单的 QPS 节流能解决的问题，而是配额已经很低。

客户端设置：

```ts
const MIN_REQUEST_INTERVAL_MS = 800;
const RATE_LIMIT_BACKOFF_MS = [15_000, 45_000, 120_000];  // 限频退避
const NETWORK_BACKOFF_MS = [2_000, 5_000, 10_000];        // 网络错误退避
```

串行队列保证任意时刻只有一个请求在飞：

```ts
private call<T>(apiPath, body, signal): Promise<T> {
  const task = this.queue.then(
    () => this.callWithRetry(apiPath, body, signal),
    () => this.callWithRetry(apiPath, body, signal),   // 前一个失败也要继续
  );
  this.queue = task.catch(() => undefined);            // 队列本身不能中断
  return task;
}
```

两个 `.then` 分支都要写：`queue` 是上一个任务的 promise，如果它 reject 了，只写成功分支会让后续所有请求都被跳过。`this.queue = task.catch(...)` 同理，把错误吞掉让队列继续。

## 复现方法

`smoke.mjs` 是不进 Obsidian、直接打真实接口的只读冒烟脚本：

```bash
node smoke.mjs
```

它会验证：`list_notebook` 的字段名、`note_number` 是否存在、`list_note` 翻页是否重复、已分类/未分类是否共存、`get_doc_content` 是否返回 Markdown、信封字段是 `code` 还是 `retcode`。

脚本从 `~/.config/ima/client_id` 和 `~/.config/ima/api_key` 读凭据（这两个文件不入库）。
