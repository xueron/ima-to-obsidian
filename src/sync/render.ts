/**
 * 笔记渲染：把 IMA 返回的 Markdown 包装成带 frontmatter 的 Obsidian 文件。
 *
 * 与旧实现的关键差异：
 * - frontmatter **保留完整身份信息**（noteId / folderId / folderName / 时间戳）。
 *   旧插件只写 `docid` 甚至完全不写，导致下次同步无法判断「这个文件到底是哪篇笔记」，
 *   只能靠文件名猜，这是重复的直接原因。
 * - `created` / `modified` 取 IMA 的真实时间，而不是 `Date.now()`。
 *   旧插件用当前时间，导致上千篇笔记的 created 全都是「同步那天」，时间线全废。
 */

import type { ImaNote } from '../api/types';

export interface RenderInput {
	note: ImaNote;
	/** 已处理过的正文（图片链接已改写为本地附件） */
	body: string;
	/** 附件在 vault 内的相对路径前缀，用于生成本地链接 */
	syncedAt: number;
	/** 正文里引用的附件是否已本地化 */
	imagesLocalized: boolean;
}

/** frontmatter 里身份字段的键名，同步判重时读这些键 */
export const FM_NOTE_ID = 'ima_note_id';
export const FM_FOLDER_ID = 'ima_folder_id';
export const FM_FOLDER_NAME = 'ima_folder_name';
export const FM_MODIFY_TIME = 'ima_modify_time';

const escapeYaml = (value: string): string => {
	if (/[:#\-{}[\]&*!|>'"%@`]/.test(value) || /^\s|\s$/.test(value)) {
		return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
	}
	return value;
};

const toIsoDate = (ms: string | undefined): string => {
	const value = Number(ms);
	if (!Number.isFinite(value) || value <= 0) {
		return '';
	}
	return new Date(value).toISOString();
};

const toDateOnly = (ms: string | undefined): string => {
	const value = Number(ms);
	if (!Number.isFinite(value) || value <= 0) {
		return '';
	}
	return new Date(value).toISOString().slice(0, 10);
};

/**
 * 转义正文里会被 Obsidian 误解析的字符。
 *
 * 只处理两种情况：
 * 1. `#` 后紧跟中文/字母且不在标题行 → 会变成 tag。用 `\#` 转义。
 * 2. 行首的 `#` 若是标题则保留。
 *
 * 表格里的 `\~` 之类转义保持原样，不动内容。
 */
const escapeInlineHash = (body: string): string => {
	return body
		.split('\n')
		.map((line) => {
			// 标题行（# + 空格）原样保留
			if (/^\s{0,3}#{1,6}\s/.test(line)) {
				return line;
			}
			// 代码块内的行不处理（粗略判断：以 4 空格或 tab 缩进的跳过）
			if (/^(\s{4,}|\t)/.test(line)) {
				return line;
			}
			return line.replace(/(^|[^\w\\])#(?=[\u4e00-\u9fa5A-Za-z])/g, '$1\\#');
		})
		.join('\n');
};

/** 生成完整文件内容 */
export function renderNote(input: RenderInput): string {
	const { note, body } = input;
	const created = toIsoDate(note.create_time);
	const modified = toIsoDate(note.modify_time);
	const createdDay = toDateOnly(note.create_time);
	const folderName = note.note_ext_info?.folder_name ?? '';
	const folderId = note.note_ext_info?.folder_id ?? '';

	const lines: string[] = ['---'];
	lines.push(`${FM_NOTE_ID}: "${note.note_id}"`);
	if (folderId) {
		lines.push(`${FM_FOLDER_ID}: "${folderId}"`);
	}
	if (folderName) {
		lines.push(`${FM_FOLDER_NAME}: ${escapeYaml(folderName)}`);
	}
	if (createdDay) {
		lines.push(`created: ${createdDay}`);
	}
	if (modified) {
		lines.push(`modified: ${modified}`);
		lines.push(`${FM_MODIFY_TIME}: ${Number(note.modify_time) || 0}`);
	}
	lines.push('tags:');
	lines.push('  - ima');
	lines.push(`ima_synced_at: ${new Date(input.syncedAt).toISOString()}`);
	if (!input.imagesLocalized) {
		lines.push('ima_images_localized: false');
	}
	lines.push('---');
	lines.push('');

	const trimmed = body.replace(/^\uFEFF/, '').trimStart();
	return `${lines.join('\n')}${escapeInlineHash(trimmed)}\n`;
}

/** 从文件内容里读 frontmatter 的某个键（纯文本解析，不依赖 metadataCache） */
export function readFrontmatterValue(content: string, key: string): string | null {
	if (!content.startsWith('---')) {
		return null;
	}
	const end = content.indexOf('\n---', 3);
	if (end < 0) {
		return null;
	}
	const header = content.slice(3, end);
	const re = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm');
	const match = re.exec(header);
	if (!match?.[1]) {
		return null;
	}
	return match[1].trim().replace(/^["']|["']$/g, '');
}

/** 去掉 frontmatter，便于比较正文是否变化 */
export function stripFrontmatter(content: string): string {
	if (!content.startsWith('---')) {
		return content;
	}
	const end = content.indexOf('\n---', 3);
	if (end < 0) {
		return content;
	}
	return content.slice(end + 4).replace(/^\r?\n/, '');
}
