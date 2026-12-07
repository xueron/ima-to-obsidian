/**
 * 同步引擎。
 *
 * 针对旧插件的三个痛点，这里的设计分别是：
 *
 * 【1. 笔记重复】→ 用「持久化状态表 + frontmatter 双重身份」定位文件
 *   旧实现靠扫描目录 + 文件名猜身份，一旦文件名变化就认不出是同一篇，于是新建副本。
 *   这里 `state.notes[noteId].path` 记住每篇笔记上次落盘的确切路径，同步时优先原地覆盖；
 *   状态丢失时才回退到「扫目录读 frontmatter 的 ima_note_id」，仍失败才用标题猜。
 *   命名不带时间戳/ID 后缀，所以标题不变则路径恒定。
 *
 * 【2. 不分文件夹】→ `note_ext_info.folder_name` 直接拼进路径
 *   `list_note` 一次返回就带单个笔记的 folder_name，不需要额外请求。
 *
 * 【3. 状态不可见】→ 每个阶段、每篇笔记都回调 `onProgress`
 *
 * 另外内置两个保护：
 * - 云端列表为空时拒绝执行删除，避免因为一次异常响应把本地笔记清空
 * - 同一批次内目标路径冲突时按 noteId 稳定分配到不同文件名，保证结果可复现
 */

import { TFile, TFolder, type App } from 'obsidian';
import { ImaApiError, type ImaClient } from '../api/client';
import { RATE_LIMIT_CODES } from '../api/types';
import type { ImaNote } from '../api/types';
import type { ImaSyncSettings, NoteRecord, SyncState } from '../settings';
import { ImageResolver } from './images';
import { bodyFingerprint, joinPath, sanitizeFilename } from '../utils/path';
import {
	FM_NOTE_ID,
	readFrontmatterValue,
	renderNote,
	stripFrontmatter,
} from './render';
import {
	emptyResult,
	type NoteOutcome,
	type SyncProgress,
	type SyncResult,
} from './types';

export interface SyncEngineOptions {
	app: App;
	client: ImaClient;
	settings: ImaSyncSettings;
	state: SyncState;
	/** 进度回调 */
	onProgress: (progress: SyncProgress) => void;
	/** 调试日志 */
	onDebug?: (message: string) => void;
	/** 取消信号 */
	signal?: AbortSignal;
	/** 状态变更后立即持久化（避免中途崩溃丢失进度） */
	persistState: () => Promise<void>;
}

const MAX_DETAIL = 50;

/**
 * 连续限频熔断阈值。
 *
 * 实测 `get_doc_content` 的限频是「令牌桶近枯竭」型（返回 200005 请明日再试），
 * 不是普通 QPS 超限：继续逐篇重试只会把剩余额度全烧光，一篇也救不回来。
 * 所以一旦连续 N 篇都因限频失败，就主动停下这一轮，
 * 把已经同步好的部分落盘，让用户明天（或稍后）再继续。
 * 状态表保证了下次只拉没同步过的，不会重头再来。
 */
const RATE_LIMIT_BREAKER = 3;

export class SyncEngine {
	private readonly opts: SyncEngineOptions;
	private progress: SyncProgress;
	private result: SyncResult;
	/** 本次运行中已被占用的路径，避免同一标题的笔记互相覆盖 */
	private claimedPaths = new Set<string>();
	/** 目录存在性缓存，减少 adapter.exists 调用 */
	private folderCache = new Set<string>();
	/** 连续因限频失败的篇数，达到阈值就熔断本轮 */
	private consecutiveRateLimit = 0;
	/** 本轮是否因限频提前中止 */
	private pausedForRateLimit = false;

	constructor(options: SyncEngineOptions) {
		this.opts = options;
		this.progress = {
			phase: 'idle',
			done: 0,
			total: 0,
			current: '',
			currentFolder: '',
			notes: [],
		};
		this.result = emptyResult();
	}

	/** 执行同步 */
	async run(): Promise<SyncResult> {
		this.result = emptyResult();
		this.result.startedAt = Date.now();
		this.claimedPaths.clear();
		this.folderCache.clear();
		this.consecutiveRateLimit = 0;
		this.pausedForRateLimit = false;

		const { settings, client } = this.opts;

		try {
			// ---- 1. 笔记本 ----
			this.emit({ phase: 'folders', current: '读取笔记本列表', done: 0, total: 0 });
			const folders = await client.listNotebooks(this.opts.signal);
			this.result.folderCount = folders.length;

			const enabledFolderIds = this.resolveEnabledFolders(folders);

			// ---- 2. 笔记列表 ----
			this.emit({
				phase: 'listing',
				current: '获取笔记列表',
				done: 0,
				total: 0,
			});
			const allNotes = await client.listAllNotes(
				(notes, total) => {
					this.emit({
						phase: 'listing',
						current: `已获取 ${total} 篇`,
						done: total,
						total,
					});
					// 列表接口很快，这里不写盘
					void notes;
				},
				this.opts.signal,
			);
			this.result.remoteCount = allNotes.length;

			const pending = allNotes.filter((note) => {
				const folderId = note.note_ext_info?.folder_id ?? '';
				if (!settings.syncNotes) {
					return false;
				}
				// 未分类笔记不属于任何笔记本，靠独立开关控制，
				// 否则会被「只同步勾选笔记本」的过滤逻辑整批漏掉
				if (!folderId) {
					return settings.syncUncategorized;
				}
				// 只同步勾选的笔记本；未勾选任何时同步全部
				if (enabledFolderIds.size > 0) {
					return enabledFolderIds.has(folderId);
				}
				return true;
			});

			// ---- 3. 逐篇同步 ----
			let index = 0;
			for (const note of pending) {
				if (this.opts.signal?.aborted) {
					this.result.cancelled = true;
					this.emit({ phase: 'cancelled', current: '已取消' });
					break;
				}
				if (this.pausedForRateLimit) {
					// 剩余笔记留到下次，不计入失败也不计入跳过
					this.result.skipped += 1;
					continue;
				}
				index += 1;
				const folderName = note.note_ext_info?.folder_name?.trim() || '未分类';
				this.emit({
					phase: 'notes',
					current: note.title || note.note_id,
					currentFolder: folderName,
					done: index,
					total: pending.length,
				});
				await this.syncOne(note, folderName);
				// 每篇落盘后刷一次状态（由调用方做合批，不会真的每篇都写文件），
				// 这样即便中途被中断，已完成的笔记也不会在下次同步时重新拉一遍。
				await this.opts.persistState();
			}

			// ---- 4. 删除同步 ----
			if (!this.result.cancelled && settings.syncDeleteMode !== 'keep') {
				await this.handleDeletions(allNotes);
			}

			this.result.finishedAt = Date.now();
			if (!this.result.cancelled) {
				this.result.phase = 'done';
				this.opts.state.lastSyncAt = Date.now();
				await this.opts.persistState();
			}
			const current = this.result.cancelled
				? '已取消'
				: this.pausedForRateLimit
					? `因限频提前结束，已同步 ${this.result.created + this.result.updated} 篇`
					: '同步完成';
			this.emit({
				phase: this.result.cancelled ? 'cancelled' : 'done',
				current,
			});
		} catch (error) {
			this.result.finishedAt = Date.now();
			this.result.phase = 'error';
			this.result.error = this.describeError(error);
			this.emit({ phase: 'error', current: this.result.error });
		}

		return this.result;
	}

	/** 计算要同步的笔记本集合；空集合表示「全部」 */
	private resolveEnabledFolders(folders: { folder_id: string; name: string }[]): Set<string> {
		const selected = this.opts.settings.folders;
		const enabled = new Set<string>();
		for (const folder of folders) {
			const entry = selected[folder.folder_id];
			// 未配置过的新笔记本默认同步，避免新增笔记本被静默漏掉
			const isEnabled = entry ? entry.enabled : true;
			if (isEnabled) {
				enabled.add(folder.folder_id);
			}
			// 顺手补齐名称，便于设置页展示
			if (!entry) {
				selected[folder.folder_id] = {
					folderId: folder.folder_id,
					folderName: folder.name,
					enabled: true,
				};
			} else if (entry.folderName !== folder.name) {
				entry.folderName = folder.name;
			}
		}
		// 如果用户把所有笔记本都取消了，视为「全部」以免同步为空
		return enabled;
	}

	/** 同步单篇笔记 */
	private async syncOne(note: ImaNote, folderName: string): Promise<void> {
		const { settings, state } = this.opts;
		const existing = state.notes[note.note_id];
		const remoteModify = Number(note.modify_time) || 0;

		// 快速跳过：时间戳和标题都没变，且目标文件仍在
		if (
			settings.skipUnchanged &&
			existing &&
			existing.modifyTime === remoteModify &&
			existing.title === note.title &&
			// 上次有图片没下载成功时不能跳过，否则那些图永远补不回来
			existing.imagesLocalized !== false
		) {
			const stillThere = await this.app().vault.adapter.exists(existing.path);
			if (stillThere) {
				this.result.unchanged += 1;
				this.emit({ current: note.title });
				return;
			}
		}

		let body: string;
		try {
			this.emit({ phase: 'writing', current: note.title });
			body = await this.opts.client.getNoteContent(note.note_id, this.opts.signal);
		} catch (error) {
			this.result.failed += 1;
			this.pushFailure({
				noteId: note.note_id,
				title: note.title,
				folderName,
				kind: 'failed',
				reason: this.describeError(error),
			});

			if (this.isRateLimitError(error)) {
				this.consecutiveRateLimit += 1;
				if (this.consecutiveRateLimit >= RATE_LIMIT_BREAKER && !this.pausedForRateLimit) {
					this.pausedForRateLimit = true;
					this.result.pausedForRateLimit = true;
					this.opts.onDebug?.(
						`连续 ${this.consecutiveRateLimit} 篇被限频，中止本轮以保留额度`,
					);
				}
			} else {
				// 非限频错误（无权限、已删除等）不累计，避免误熔断
				this.consecutiveRateLimit = 0;
			}

			this.emit({ current: note.title });
			return;
		}
		this.consecutiveRateLimit = 0;

		// ---- 图片本地化 ----
		let imagesLocalized = true;
		if (settings.downloadImages) {
			const resolver = new ImageResolver({
				vault: this.app().vault,
				client: this.opts.client,
				attachmentDir: joinPath(settings.syncRootPath, settings.attachmentFolderName),
				cache: state.media,
				reuseExisting: true,
				onDebug: this.opts.onDebug,
			});
			const imageResult = await resolver.resolveAll(body);
			body = imageResult.body;
			this.result.imagesDownloaded += imageResult.localized;
			if (imageResult.failed > 0) {
				imagesLocalized = false;
			}
			if (imageResult.imageCount > 0) {
				this.opts.onDebug?.(
					`${note.title}: 图片 ${imageResult.localized}/${imageResult.imageCount} 已本地化`,
				);
			}
		}

		const content = renderNote({
			note,
			body,
			syncedAt: Date.now(),
			imagesLocalized,
		});
		const hash = bodyFingerprint(stripFrontmatter(content));

		const dir = this.targetDir(folderName);
		const targetPath = await this.resolveTargetPath(dir, note, existing);
		const absolutePath = targetPath;

		// 内容未变则跳过写盘（时间戳变了但正文没变的情况）
		if (settings.skipUnchanged && existing && existing.bodyHash === hash) {
			const file = this.app().vault.getAbstractFileByPath(absolutePath);
			if (file instanceof TFile) {
				state.notes[note.note_id] = {
					...existing,
					path: absolutePath,
					modifyTime: remoteModify,
					title: note.title,
				};
				this.result.unchanged += 1;
				this.emit({ current: note.title });
				return;
			}
		}

		try {
			await this.ensureFolder(dir);
			const existingFile = this.app().vault.getAbstractFileByPath(absolutePath);
			if (existingFile instanceof TFile) {
				await this.app().vault.modify(existingFile, content);
				this.result.updated += 1;
			} else {
				await this.app().vault.create(absolutePath, content);
				this.result.created += 1;
			}

			const record: NoteRecord = {
				noteId: note.note_id,
				path: absolutePath,
				title: note.title,
				folderId: note.note_ext_info?.folder_id ?? '',
				folderName,
				modifyTime: remoteModify,
				bodyHash: hash,
				imagesLocalized,
				syncedAt: Date.now(),
			};
			state.notes[note.note_id] = record;
		} catch (error) {
			this.result.failed += 1;
			this.pushFailure({
				noteId: note.note_id,
				title: note.title,
				folderName,
				kind: 'failed',
				reason: this.describeError(error),
			});
		}
		this.emit({ current: note.title });
	}

	/** 计算笔记应写入的目录 */
	private targetDir(folderName: string): string {
		const { settings } = this.opts;
		const base = joinPath(settings.syncRootPath, settings.notesFolderName);
		if (!settings.splitByNotebook) {
			return base;
		}
		return joinPath(base, sanitizeFilename(folderName));
	}

	/**
	 * 解析目标路径。这是「不重复」的核心。
	 *
	 * 判定顺序：
	 * 1. 状态表记录的路径若仍属于本笔记（或已不存在）→ 直接复用
	 * 2. 否则扫描目录，找 frontmatter 里 ima_note_id 等于本篇的文件 → 复用
	 * 3. 否则用标题做基础名；若该名字被别的 noteId 占用，追加序号
	 */
	private async resolveTargetPath(
		dir: string,
		note: ImaNote,
		existing: NoteRecord | undefined,
	): Promise<string> {
		// 1. 状态表命中
		if (existing?.path) {
			const sameDir = existing.path.startsWith(`${dir}/`);
			if (sameDir && !this.claimedPaths.has(existing.path)) {
				const occupant = await this.readNoteIdAt(existing.path);
				if (occupant === null || occupant === note.note_id) {
					this.claimedPaths.add(existing.path);
					return existing.path;
				}
			}
		}

		// 2. 扫目录按 frontmatter 身份匹配
		const byIdentity = await this.findByIdentity(dir, note.note_id);
		if (byIdentity && !this.claimedPaths.has(byIdentity)) {
			this.claimedPaths.add(byIdentity);
			return byIdentity;
		}

		// 3. 用标题，冲突则追加序号
		const base = sanitizeFilename(note.title || note.note_id);
		for (let n = 1; n <= 50; n += 1) {
			const candidate = joinPath(dir, n === 1 ? `${base}.md` : `${base} ${n}.md`);
			if (this.claimedPaths.has(candidate)) {
				continue;
			}
			const occupant = await this.readNoteIdAt(candidate);
			if (occupant === null || occupant === note.note_id) {
				this.claimedPaths.add(candidate);
				return candidate;
			}
		}
		const fallback = joinPath(dir, `${base} ${note.note_id}.md`);
		this.claimedPaths.add(fallback);
		return fallback;
	}

	/** 读某个路径下文件的 ima_note_id；文件不存在返回 null */
	private async readNoteIdAt(path: string): Promise<string | null> {
		const file = this.app().vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return null;
		}
		try {
			const content = await this.app().vault.read(file);
			return readFrontmatterValue(content, FM_NOTE_ID);
		} catch {
			return null;
		}
	}

	/** 在目录里找 frontmatter 身份匹配的文件 */
	private async findByIdentity(dir: string, noteId: string): Promise<string | null> {
		const abstract = this.app().vault.getAbstractFileByPath(dir);
		if (!(abstract instanceof TFolder)) {
			return null;
		}
		for (const child of abstract.children) {
			if (!(child instanceof TFile) || child.extension !== 'md') {
				continue;
			}
			try {
				const content = await this.app().vault.read(child);
				if (readFrontmatterValue(content, FM_NOTE_ID) === noteId) {
					return child.path;
				}
			} catch {
				// 读失败就跳过，不影响主流程
			}
		}
		return null;
	}

	/** 处理「云端已删除」的本地笔记 */
	private async handleDeletions(remoteNotes: ImaNote[]): Promise<void> {
		// 保护：云端列表异常为空时不做删除，避免误删整个库
		if (remoteNotes.length === 0) {
			this.opts.onDebug?.('云端返回 0 篇，跳过删除同步以防误删');
			return;
		}
		const remoteIds = new Set(remoteNotes.map((n) => n.note_id));
		const mode = this.opts.settings.syncDeleteMode;

		for (const [noteId, record] of Object.entries(this.opts.state.notes)) {
			if (remoteIds.has(noteId)) {
				continue;
			}
			const file = this.app().vault.getAbstractFileByPath(record.path);
			if (!(file instanceof TFile)) {
				delete this.opts.state.notes[noteId];
				continue;
			}
			try {
				if (mode === 'delete') {
					// 交给 Obsidian 的回收站逻辑，尊重用户「删除文件」偏好设置
					await this.app().fileManager.trashFile(file);
					delete this.opts.state.notes[noteId];
				} else if (mode === 'mark-deleted') {
					const content = await this.app().vault.read(file);
					const marked = content.replace(/^---\n/, '---\nima_deleted: true\n');
					await this.app().vault.modify(file, marked);
				}
				this.result.deleted += 1;
			} catch (error) {
				this.opts.onDebug?.(`删除失败 ${record.path}: ${String(error)}`);
			}
		}
	}

	private async ensureFolder(dir: string): Promise<void> {
		if (!dir || this.folderCache.has(dir)) {
			return;
		}
		const segments = dir.split('/').filter(Boolean);
		let current = '';
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			if (this.folderCache.has(current)) {
				continue;
			}
			const exists = await this.app().vault.adapter.exists(current);
			if (!exists) {
				try {
					await this.app().vault.createFolder(current);
				} catch {
					// 并发创建时可能已存在，忽略
				}
			}
			this.folderCache.add(current);
		}
	}

	private pushFailure(outcome: NoteOutcome): void {
		if (this.result.failures.length < MAX_DETAIL) {
			this.result.failures.push(outcome);
		}
	}

	private emit(patch: Partial<SyncProgress>): void {
		const next: SyncProgress = {
			...this.progress,
			...patch,
			notes: this.progress.notes,
		};
		// phase 未在 patch 里指定时保留原值
		if (!patch.phase) {
			next.phase = this.progress.phase;
		}
		this.progress = next;
		this.opts.onProgress(next);
	}

	private app(): App {
		return this.opts.app;
	}

	/** 判断是否属于「额度型」限频，只有这类才触发熔断 */
	private isRateLimitError(error: unknown): boolean {
		if (!(error instanceof ImaApiError)) {
			return false;
		}
		return RATE_LIMIT_CODES.has(error.code) || /频控|限频|超量|限流/i.test(error.message);
	}

	private describeError(error: unknown): string {
		if (error instanceof ImaApiError) {
			return error.message;
		}
		if (error instanceof Error) {
			return error.message;
		}
		return String(error);
	}
}
