/**
 * 同步进度与结果的数据结构。
 *
 * 这三个问题是旧插件的核心痛点，都落在这里被显式建模：
 * - 状态不可见 → `SyncProgress` 带 phase/counts/current，UI 实时刷新
 * - 笔记重复   → `NoteOutcome` 区分 created/updated/unchanged/skipped，可审计
 * - 不分文件夹 → `folderName` 贯穿进度和结果
 */

export type SyncPhase =
	| 'idle'
	| 'listing'
	| 'folders'
	| 'notes'
	| 'writing'
	| 'done'
	| 'cancelled'
	| 'error';

export interface SyncProgress {
	phase: SyncPhase;
	/** 已完成数 */
	done: number;
	/** 总数（未知时为 0） */
	total: number;
	/** 当前正在处理的笔记标题 */
	current: string;
	/** 当前所属笔记本 */
	currentFolder: string;
	/** 已发现的问题（限频、无权限等） */
	notes: string[];
}

export type NoteOutcomeKind =
	| 'created'
	| 'updated'
	| 'unchanged'
	| 'skipped'
	| 'failed'
	| 'deleted';

export interface NoteOutcome {
	noteId: string;
	title: string;
	folderName: string;
	kind: NoteOutcomeKind;
	/** 落盘路径 */
	path?: string;
	/** 失败或跳过原因 */
	reason?: string;
	imageCount?: number;
	imageLocalized?: number;
}

export interface SyncResult {
	startedAt: number;
	finishedAt: number;
	phase: SyncPhase;
	/** 笔记本总数 */
	folderCount: number;
	/** 云端笔记总数 */
	remoteCount: number;
	created: number;
	updated: number;
	unchanged: number;
	skipped: number;
	failed: number;
	deleted: number;
	/** 下载的图片数 */
	imagesDownloaded: number;
	/** 失败明细（最多保留 50 条） */
	failures: NoteOutcome[];
	/** 跳过明细（最多保留 50 条） */
	skips: NoteOutcome[];
	/** 致命错误信息 */
	error?: string;
	/** 是否被用户取消 */
	cancelled: boolean;
	/** 是否因限频提前中止（剩余笔记留待下次） */
	pausedForRateLimit: boolean;
}

export const emptyProgress = (): SyncProgress => ({
	phase: 'idle',
	done: 0,
	total: 0,
	current: '',
	currentFolder: '',
	notes: [],
});

export const emptyResult = (): SyncResult => ({
	startedAt: Date.now(),
	finishedAt: 0,
	phase: 'idle',
	folderCount: 0,
	remoteCount: 0,
	created: 0,
	updated: 0,
	unchanged: 0,
	skipped: 0,
	failed: 0,
	deleted: 0,
	imagesDownloaded: 0,
	failures: [],
	skips: [],
	cancelled: false,
	pausedForRateLimit: false,
});

/** 进度阶段的中文标签 */
export const PHASE_LABEL: Record<SyncPhase, string> = {
	idle: '空闲',
	listing: '获取笔记列表',
	folders: '读取笔记本',
	notes: '拉取笔记内容',
	writing: '写入文件',
	done: '完成',
	cancelled: '已取消',
	error: '出错',
};
