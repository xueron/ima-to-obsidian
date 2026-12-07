/**
 * 路径与文件名工具。
 *
 * 关键设计：文件名里**不放时间戳、不放 docId 后缀**。
 * 旧插件为了避重名把 docId 拼进文件名（`标题-74550516.md`），
 * 结果同一篇笔记每次同步可能生成新文件，这是重复的根源之一。
 * 这里的命名规则是「标题.[ext]」，重名时由 fingerprint 决定复用还是另起，
 * 并且始终以「标题是否已被**别的** noteId 占用」为唯一判据。
 */

const ILLEGAL_CHARS = /[\\/:*?"<>|#^[\]]/g;

/** 把标题清洗成合法的 Obsidian 文件名（不含扩展名） */
export function sanitizeFilename(title: string): string {
	const cleaned = title
		.replace(ILLEGAL_CHARS, '_')
		// Obsidian 不支持以点开头或结尾的文件名，也避免行尾空格
		.replace(/^[.\s]+/, '')
		.replace(/[.\s]+$/, '')
		// 连续空白折叠，避免文件名里出现怪异的空格串
		.replace(/\s+/g, ' ')
		.slice(0, 120);
	return cleaned.length > 0 ? cleaned : 'untitled';
}

/** 判断文件名是否与给定标题对应的基础名一致（用于识别旧命名） */
export function basenameWithoutExt(path: string): string {
	const name = path.split('/').pop() ?? path;
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(0, dot) : name;
}

/** 拼接 vault 相对路径 */
export function joinPath(...parts: string[]): string {
	return parts
		.filter((p) => p !== undefined && p !== null && p !== '')
		.map((p) => p.replace(/^\/+|\/+$/g, ''))
		.filter((p) => p.length > 0)
		.join('/');
}

/** 取父目录（vault 相对），根目录返回空串 */
export function parentPath(path: string): string {
	const idx = path.lastIndexOf('/');
	return idx > 0 ? path.slice(0, idx) : '';
}

/** 从 URL 里提取 media_id */
export function extractMediaId(url: string): string | null {
	const match = /[?&]media_id=([A-Za-z0-9_]+)/.exec(url);
	return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** 从 URL 推断扩展名 */
export function guessExtension(url: string, contentType = ''): string {
	const withoutQuery = url.split('?')[0] ?? url;
	const match = /\.([A-Za-z0-9]{2,5})$/.exec(withoutQuery);
	if (match?.[1]) {
		return match[1].toLowerCase();
	}
	// COS 的图片 URL 常带 wx_fmt 参数
	const fmt = /[?&]wx_fmt=([A-Za-z0-9]+)/.exec(url);
	if (fmt?.[1]) {
		return fmt[1].toLowerCase();
	}
	const byType: Record<string, string> = {
		'image/png': 'png',
		'image/jpeg': 'jpg',
		'image/webp': 'webp',
		'image/gif': 'gif',
		'image/svg+xml': 'svg',
	};
	return byType[contentType.split(';')[0]?.trim() ?? ''] ?? 'png';
}

/**
 * 为附件生成稳定文件名。
 * 用 mediaId 的哈希片段保证同一张图永远同名，不同图不会撞名。
 */
export function stableMediaName(mediaId: string, url: string, contentType = ''): string {
	const hash = simpleHash(mediaId).slice(0, 12);
	const ext = guessExtension(url, contentType);
	return `ima-${hash}.${ext}`;
}

/** 稳定短哈希（FNV-1a 变体），仅用于生成文件名，不做加密 */
export function simpleHash(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < input.length; i += 1) {
		const c = input.charCodeAt(i);
		h1 = (h1 ^ c) * 0x01000193;
		h2 = (h2 + c * 31) >>> 0;
	}
	const a = (h1 >>> 0).toString(16).padStart(8, '0');
	const b = (h2 >>> 0).toString(16).padStart(8, '0');
	return a + b;
}

/** 生成正文指纹，用于「内容没变就跳过写入」 */
export function bodyFingerprint(body: string): string {
	return simpleHash(body);
}
