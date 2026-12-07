/**
 * 设置与持久化状态的数据结构。
 *
 * 设计要点：
 * - `syncState` 与界面设置分开持久化，避免每次改设置都重写同步进度。
 * - `folders` 用对象而非数组存放笔记本映射，便于按 folderId 直接命中。
 */

/** 单个笔记本的同步勾选状态（按 folderId 存储，改名不影响） */
export interface FolderSelection {
	folderId: string;
	folderName: string;
	enabled: boolean;
}

export interface ImaSyncSettings {
	/** IMA OpenAPI Client ID（与 api_key 配对使用） */
	clientId: string;
	/** IMA OpenAPI API Key */
	apiKey: string;
	/** 同步根目录（相对 vault） */
	syncRootPath: string;
	/** 是否按笔记本分目录 */
	splitByNotebook: boolean;

	/** 是否同步笔记正文 */
	syncNotes: boolean;
	/**
	 * 是否同步「未分类」笔记。
	 *
	 * 实测 IMA 里有大量笔记的 folder_id 为空（本账号 472 篇里 118 篇），
	 * 这些笔记不属于任何笔记本。若按「勾选的笔记本」过滤，它们会被静默漏掉，
	 * 所以必须单独给一个开关，默认开启。
	 */
	syncUncategorized: boolean;
	/** 是否同步附件/图片到本地 */
	downloadImages: boolean;

	/** 仅在正文变化时重写文件 */
	skipUnchanged: boolean;
	/** 删除策略：本地有但云端已无 */
	syncDeleteMode: SyncDeleteMode;

	/** 自动同步间隔（分钟，0 = 关闭） */
	syncIntervalMinutes: number;
	/** 是否在 Obsidian 启动后自动同步 */
	syncOnStartup: boolean;

	/** 笔记同步到的子目录名（syncRootPath 下） */
	notesFolderName: string;
	/** 附件同步到的子目录名（syncRootPath 下） */
	attachmentFolderName: string;

	/** 各笔记本的勾选状态 */
	folders: Record<string, FolderSelection>;

	/** 界面语言 */
	uiLanguage: 'zh' | 'en';
	/** 调试日志 */
	debugLog: boolean;
}

export type SyncDeleteMode = 'delete' | 'keep' | 'mark-deleted';

/** 单篇笔记的同步记录，用于增量判断和命名稳定性 */
export interface NoteRecord {
	noteId: string;
	/** 最终落盘的相对路径（vault 相对），用于删除和重名处理 */
	path: string;
	title: string;
	folderId: string;
	folderName: string;
	modifyTime: number;
	/** 正文指纹，值相同则跳过写入 */
	bodyHash: string;
	/** 上次是否把所有图片都成功本地化；为 false 时下次同步会重试，不会永久跳过 */
	imagesLocalized?: boolean;
	syncedAt: number;
}

/** 同步状态（单独文件持久化） */
export interface SyncState {
	version: number;
	lastSyncAt: number;
	/** noteId -> 记录 */
	notes: Record<string, NoteRecord>;
	/** mediaId -> 本地附件相对路径，避免重复下载 */
	media: Record<string, string>;
}

export const DEFAULT_SETTINGS: ImaSyncSettings = {
	clientId: '',
	apiKey: '',
	syncRootPath: 'IMA',
	splitByNotebook: true,

	syncNotes: true,
	syncUncategorized: true,
	downloadImages: true,

	skipUnchanged: true,
	syncDeleteMode: 'keep',

	syncIntervalMinutes: 0,
	syncOnStartup: false,

	notesFolderName: 'Notes',
	attachmentFolderName: 'Attachments',

	folders: {},

	uiLanguage: 'zh',
	debugLog: false,
};

export const DEFAULT_STATE: SyncState = {
	version: 1,
	lastSyncAt: 0,
	notes: {},
	media: {},
};
