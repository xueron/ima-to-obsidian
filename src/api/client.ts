/**
 * IMA OpenAPI 客户端。
 *
 * 设计取舍（基于对旧实现和实测限频行为的分析）：
 *
 * 1. **串行请求队列**：IMA 对同 apiKey 有严格的频控，实测连续快速请求会返回
 *    `200005 请求超量`。这里把所有请求放进单条串行队列并强制最小间隔，
 *    而不是靠并发+失败重试去撞运气。
 * 2. **限频错误单独退避**：`200005` 属于「今日额度可能已耗尽」级别，
 *    与普通 QPS 超限不同。遇到它不是无脑重试，而是长退避并上报，
 *    让用户可以中断，避免把额度全耗在无效重试上。
 * 3. **双响应格式兼容**：note/v1 用 `code`/`msg`，wiki/v1 用 `retcode`/`errmsg`。
 * 4. **可中断**：所有请求接受 `AbortSignal`，让 UI 的「停止同步」能立刻生效。
 */

import { requestUrl } from 'obsidian';
import {
	AUTH_ERROR_CODES,
	HARD_QUOTA_MSG_PATTERNS,
	RATE_LIMIT_CODES,
	RATE_LIMIT_MSG_PATTERNS,
	type ImaEnvelope,
	type ImaError,
} from './types';

const BASE_URL = 'https://ima.qq.com';

/** 请求之间的最小间隔（毫秒）。实测过短会触发 200005。 */
const MIN_REQUEST_INTERVAL_MS = 800;

/**
 * 分页大小。
 *
 * 实测 IMA 两个列表接口的 limit 上限都是 20，超过会直接返回
 * `code=51 invalid ListNoteReq.Limit: value must be inside range (0, 20]`。
 * 这个错误不是限频、不可重试，所以必须硬编码在合法区间内。
 */
const PAGE_LIMIT = 20;

/** 限频后的退避梯度（毫秒）。刻意拉长，避免把当日额度打光。 */
const RATE_LIMIT_BACKOFF_MS = [15_000, 45_000, 120_000];

/** 网络类错误的重试梯度 */
const NETWORK_BACKOFF_MS = [2_000, 5_000, 10_000];

export interface ImaClientOptions {
	clientId: string;
	apiKey: string;
	/** 调试日志回调 */
	onDebug?: (message: string) => void;
}

/** 请求层错误信息，供 UI 展示 */
export class ImaApiError extends Error implements ImaError {
	code: number;
	retryable: boolean;

	constructor(message: string, code: number, retryable: boolean) {
		super(message);
		this.name = 'ImaApiError';
		this.code = code;
		this.retryable = retryable;
	}
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new ImaApiError('已取消', -1, false));
			return;
		}
		const timer = window.setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			window.clearTimeout(timer);
			reject(new ImaApiError('已取消', -1, false));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});

export class ImaClient {
	private readonly clientId: string;
	private readonly apiKey: string;
	private readonly onDebug: (message: string) => void;

	/** 上次请求完成的时间戳，用于节流 */
	private lastRequestAt = 0;
	/** 串行队列尾指针 */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(options: ImaClientOptions) {
		this.clientId = options.clientId.trim();
		this.apiKey = options.apiKey.trim();
		this.onDebug = options.onDebug ?? (() => undefined);
	}

	hasCredentials(): boolean {
		return this.clientId.length > 0 && this.apiKey.length > 0;
	}

	/** 列出全部笔记本 */
	async listNotebooks(signal?: AbortSignal): Promise<import('./types').ImaFolder[]> {
		const folders: import('./types').ImaFolder[] = [];
		let cursor = '';
		for (let page = 0; page < 200; page += 1) {
			const data = await this.call<import('./types').ImaFolderListData>(
				'openapi/note/v1/list_notebook',
				{ cursor, limit: PAGE_LIMIT },
				signal,
			);
			const batch = data.note_folder_infos ?? data.note_book_list ?? [];
			folders.push(...batch);
			if (data.is_end || batch.length === 0) {
				break;
			}
			cursor = data.next_cursor ?? String(folders.length);
		}
		return folders;
	}

	/**
	 * 列出全部笔记（不区分笔记本）。
	 *
	 * 实测 `cursor` 是**数字 offset** 而非不透明游标：传 `''` 只会重复返回首页，
	 * 必须按已取条数递增才能翻页。这里统一用 offset 递增。
	 */
	async listAllNotes(
		onBatch?: (notes: import('./types').ImaNote[], total: number) => void,
		signal?: AbortSignal,
	): Promise<import('./types').ImaNote[]> {
		const notes: import('./types').ImaNote[] = [];
		const seen = new Set<string>();
		let offset = 0;
		for (let page = 0; page < 500; page += 1) {
			const data = await this.call<import('./types').ImaNoteListData>(
				'openapi/note/v1/list_note',
				{ cursor: String(offset), limit: PAGE_LIMIT },
				signal,
			);
			const batch = data.note_book_list ?? [];
			for (const note of batch) {
				if (!seen.has(note.note_id)) {
					seen.add(note.note_id);
					notes.push(note);
				}
			}
			onBatch?.(notes, notes.length);
			if (data.is_end || batch.length === 0) {
				break;
			}
			offset += batch.length;
		}
		return notes;
	}

	/** 读取单篇笔记正文（Markdown） */
	async getNoteContent(noteId: string, signal?: AbortSignal): Promise<string> {
		const data = await this.call<import('./types').ImaNoteContentData>(
			'openapi/note/v1/get_doc_content',
			{ note_id: noteId, target_content_format: 1 },
			signal,
		);
		return data.content ?? '';
	}

	/**
	 * 用 media_id 换取新鲜签名的下载地址。
	 *
	 * 这是图片能长期可用的关键：正文里内嵌的 COS URL 带 `t` 签名，
	 * 会随笔记修改时间固化并很快过期（实测旧图 100% 403 expired），
	 * 只有这个接口会实时重签。
	 */
	async getMediaInfo(
		mediaId: string,
		signal?: AbortSignal,
	): Promise<{ url: string; headers: Record<string, string> }> {
		const data = await this.call<import('./types').ImaMediaInfoData>(
			'openapi/wiki/v1/get_media_info',
			{ media_id: mediaId },
			signal,
		);
		return {
			url: data.url_info?.url ?? '',
			headers: data.url_info?.headers ?? {},
		};
	}

	/** 串行入口：保证同一时刻只有一个请求在飞，且满足最小间隔 */
	private call<T>(apiPath: string, body: unknown, signal?: AbortSignal): Promise<T> {
		const task = this.queue.then(
			() => this.callWithRetry<T>(apiPath, body, signal),
			() => this.callWithRetry<T>(apiPath, body, signal),
		);
		// 让队列不会因为某次失败而中断
		this.queue = task.catch(() => undefined);
		return task;
	}

	private async callWithRetry<T>(apiPath: string, body: unknown, signal?: AbortSignal): Promise<T> {
		let attempt = 0;
		let networkAttempt = 0;

		for (;;) {
			if (signal?.aborted) {
				throw new ImaApiError('已取消', -1, false);
			}
			await this.throttle(signal);

			let text: string;
			try {
				const response = await requestUrl({
					url: `${BASE_URL}/${apiPath}`,
					method: 'POST',
					headers: {
						'ima-openapi-clientid': this.clientId,
						'ima-openapi-apikey': this.apiKey,
						'ima-openapi-ctx': 'skill_version=ima-to-obsidian',
						'Content-Type': 'application/json',
					},
					body: JSON.stringify(body),
					throw: false,
				});
				this.lastRequestAt = Date.now();
				text = response.text;
			} catch (error) {
				this.lastRequestAt = Date.now();
				// 网络层异常（离线、DNS、超时）按短梯度重试
				const delay = NETWORK_BACKOFF_MS[Math.min(networkAttempt, NETWORK_BACKOFF_MS.length - 1)] ?? 10_000;
				networkAttempt += 1;
				this.onDebug(`网络错误 ${apiPath}: ${String(error)}，${delay}ms 后重试`);
				if (networkAttempt > NETWORK_BACKOFF_MS.length) {
					throw new ImaApiError(`网络请求失败：${String(error)}`, -1, false);
				}
				await sleep(delay, signal);
				continue;
			}

			const envelope = this.parse<T>(text, apiPath);
			const code = envelope.code ?? envelope.retcode ?? -1;
			const message = envelope.msg ?? envelope.errmsg ?? '';

			if (code === 0 && envelope.data !== undefined) {
				return envelope.data;
			}
			if (code === 0) {
				// 部分接口成功但无 data
				return {} as T;
			}

			const normalized = this.normalizeError(code, message, apiPath);

			// 当日额度耗尽：立刻失败，不进退避重试。
			// 实测这种情况下重试 100% 无效，只会额外耗掉几十秒。
			if (this.isHardQuota(code, message)) {
				throw new ImaApiError(
					`IMA 当日调用额度已耗尽（${message || code}）。已同步的笔记都保留了，明天再同步会接着拉。`,
					code,
					false,
				);
			}

			if (AUTH_ERROR_CODES.has(code)) {
				throw new ImaApiError('API Key 鉴权失败，请在设置中检查 Client ID 与 API Key', code, false);
			}
			if (normalized.retryable) {
				const delay =
					RATE_LIMIT_BACKOFF_MS[Math.min(attempt, RATE_LIMIT_BACKOFF_MS.length - 1)] ?? 120_000;
				attempt += 1;
				this.onDebug(`限频 ${apiPath}（${code} ${message}），${delay}ms 后重试`);
				if (attempt > RATE_LIMIT_BACKOFF_MS.length) {
					throw new ImaApiError(
						`IMA 请求频控已达上限（${message || code}）。建议稍后再同步，或减少勾选的笔记本后重试。`,
						code,
						false,
					);
				}
				await sleep(delay, signal);
				continue;
			}

			throw normalized;
		}
	}

	/** 解析响应体，非 JSON（如 WAF 返回 HTML）也归一为错误 */
	private parse<T>(text: string, apiPath: string): ImaEnvelope<T> {
		try {
			return JSON.parse(text) as ImaEnvelope<T>;
		} catch {
			const snippet = text.slice(0, 120).replace(/\s+/g, ' ');
			throw new ImaApiError(
				`IMA 返回了非 JSON 响应（${apiPath}）：${snippet}`,
				-1,
				false,
			);
		}
	}

	/** 是否为「今日额度耗尽」型限频 */
	private isHardQuota(code: number, message: string): boolean {
		if (!RATE_LIMIT_CODES.has(code) && !RATE_LIMIT_MSG_PATTERNS.some((re) => re.test(message))) {
			return false;
		}
		return HARD_QUOTA_MSG_PATTERNS.some((re) => re.test(message));
	}

	private normalizeError(code: number, message: string, apiPath: string): ImaApiError {
		const retryable =
			RATE_LIMIT_CODES.has(code) || RATE_LIMIT_MSG_PATTERNS.some((re) => re.test(message));
		const detail = message ? `：${message}` : '';
		if (code === 210005) {
			return new ImaApiError(
				`该笔记不是当前 API Key 账号创建，无法读取正文${detail}`,
				code,
				false,
			);
		}
		return new ImaApiError(`IMA 接口出错（${apiPath}，code=${code}）${detail}`, code, retryable);
	}

	/** 保证两次请求之间至少间隔 MIN_REQUEST_INTERVAL_MS */
	private async throttle(signal?: AbortSignal): Promise<void> {
		const elapsed = Date.now() - this.lastRequestAt;
		const wait = MIN_REQUEST_INTERVAL_MS - elapsed;
		if (wait > 0) {
			await sleep(wait, signal);
		}
	}
}
