/**
 * 图片本地化。
 *
 * 核心问题：IMA 正文里的图片是 `https://notebook.ima.myqcloud.com/...?t=xxxx&sign=...`
 * 这种 COS 签名链接，签名随「笔记最后修改时间」固化。实测旧笔记的图
 * **100% 返回 403 t info expired**，所以直接保留外链等于图全废。
 *
 * 解法有两条，缺一不可：
 * 1. `openapi/wiki/v1/get_media_info` 用 media_id 换取**实时重签**的新 URL（该接口实测可用）。
 * 2. 下载后落到本地附件目录，正文改写成 `![[attachments/ima-xxxx.webp]]`，
 *    彻底摆脱 URL 过期问题。
 */

import { requestUrl, type Vault } from 'obsidian';
import type { ImaClient } from '../api/client';
import { extractMediaId, joinPath, stableMediaName } from '../utils/path';

/** 单张图片大小上限（20MB），避免把超大 GIF 拖垮同步 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface ImageResolverOptions {
	vault: Vault;
	client: ImaClient;
	/** 附件目录（vault 相对） */
	attachmentDir: string;
	/** 已下载的 mediaId -> 相对路径缓存 */
	cache: Record<string, string>;
	/** 调试日志 */
	onDebug?: (message: string) => void;
	/** 是否复用已在磁盘上的附件 */
	reuseExisting: boolean;
}

export interface ImageResolveResult {
	body: string;
	/** 命中的图片数量 */
	imageCount: number;
	/** 成功本地化的数量 */
	localized: number;
	/** 失败数量 */
	failed: number;
}

const IMAGE_MD_RE = /!\[([^\]]*)\]\((https?:[^)\s]+)\)/g;

export class ImageResolver {
	private readonly opts: ImageResolverOptions;

	constructor(options: ImageResolverOptions) {
		this.opts = options;
	}

	/** 把正文里所有远程图片改写为本地 wikilink */
	async resolveAll(body: string): Promise<ImageResolveResult> {
		const matches: { alt: string; url: string; raw: string }[] = [];
		for (const match of body.matchAll(IMAGE_MD_RE)) {
			const url = match[2];
			if (!url) {
				continue;
			}
			// 已经是本地链接的跳过
			if (!/^https?:/.test(url)) {
				continue;
			}
			matches.push({ alt: match[1] ?? '', url: url.replace(/\\&/g, '&'), raw: match[0] });
		}

		if (matches.length === 0) {
			return { body, imageCount: 0, localized: 0, failed: 0 };
		}

		let result = body;
		let localized = 0;
		let failed = 0;

		for (const item of matches) {
			const mediaId = extractMediaId(item.url);
			try {
				let localPath: string | null = null;
				if (mediaId) {
					localPath = await this.ensureDownloaded(mediaId, item.url);
				}
				if (localPath) {
					localized += 1;
					// 用 wikilink，跨目录也能正确解析
					result = result.split(item.raw).join(`![[${localPath}]]`);
				} else {
					// 拿不到 media_id（部分老图是裸 COS 路径）→ 尝试直接下载原 URL
					const direct = await this.tryDirectDownload(item.url);
					if (direct) {
						localized += 1;
						result = result.split(item.raw).join(`![[${direct}]]`);
					} else {
						failed += 1;
					}
				}
			} catch (error) {
				failed += 1;
				this.opts.onDebug?.(`图片处理失败 ${item.url.slice(0, 80)}: ${String(error)}`);
			}
		}

		return { body: result, imageCount: matches.length, localized, failed };
	}

	/**
	 * 确保指定 mediaId 的图片已落到本地，返回相对路径。
	 * 命中缓存且文件存在时直接复用，避免每次都重新下载。
	 */
	private async ensureDownloaded(mediaId: string, rawUrl: string): Promise<string | null> {
		const cached = this.opts.cache[mediaId];
		if (cached && this.opts.reuseExisting) {
			const exists = await this.opts.vault.adapter.exists(cached);
			if (exists) {
				return cached;
			}
		}

		// 先用 media_info 换新鲜签名
		let fresh: { url: string; headers: Record<string, string> };
		try {
			fresh = await this.opts.client.getMediaInfo(mediaId);
		} catch (error) {
			this.opts.onDebug?.(`get_media_info 失败 ${mediaId.slice(0, 24)}: ${String(error)}`);
			// 兜底：用原文里的 URL 直接试一次（可能恰好还没过期）
			fresh = { url: rawUrl, headers: {} };
		}

		const target = fresh.url || rawUrl;
		if (!target) {
			return null;
		}

		const filename = stableMediaName(mediaId, target);
		const relPath = joinPath(this.opts.attachmentDir, filename);

		const exists = await this.opts.vault.adapter.exists(relPath);
		if (exists && this.opts.reuseExisting) {
			this.opts.cache[mediaId] = relPath;
			return relPath;
		}

		const bytes = await this.fetchBytes(target, fresh.headers);
		if (!bytes) {
			return null;
		}
		await this.ensureFolder(this.opts.attachmentDir);
		await this.opts.vault.adapter.writeBinary(relPath, bytes);
		this.opts.cache[mediaId] = relPath;
		return relPath;
	}

	/** 无 mediaId 的老图，直接按 URL 下载 */
	private async tryDirectDownload(url: string): Promise<string | null> {
		const key = `url:${url.split('?')[0] ?? url}`;
		const cached = this.opts.cache[key];
		if (cached && this.opts.reuseExisting) {
			const exists = await this.opts.vault.adapter.exists(cached);
			if (exists) {
				return cached;
			}
		}
		const bytes = await this.fetchBytes(url, {});
		if (!bytes) {
			return null;
		}
		const filename = stableMediaName(key, url);
		const relPath = joinPath(this.opts.attachmentDir, filename);
		await this.ensureFolder(this.opts.attachmentDir);
		await this.opts.vault.adapter.writeBinary(relPath, bytes);
		this.opts.cache[key] = relPath;
		return relPath;
	}

	/** 下载二进制，失败返回 null（不抛异常，避免单张图打断整篇同步） */
	private async fetchBytes(
		url: string,
		headers: Record<string, string>,
	): Promise<ArrayBuffer | null> {
		try {
			const response = await requestUrl({
				url,
				method: 'GET',
				headers: { 'User-Agent': 'Mozilla/5.0', ...headers },
				throw: false,
			});
			if (response.status < 200 || response.status >= 300) {
				this.opts.onDebug?.(`图片下载 HTTP ${response.status}: ${url.slice(0, 70)}`);
				return null;
			}
			const buffer = response.arrayBuffer;
			if (!buffer || buffer.byteLength === 0) {
				return null;
			}
			if (buffer.byteLength > MAX_IMAGE_BYTES) {
				this.opts.onDebug?.(`图片超限 ${buffer.byteLength} bytes，跳过`);
				return null;
			}
			return buffer;
		} catch (error) {
			this.opts.onDebug?.(`图片下载异常 ${url.slice(0, 70)}: ${String(error)}`);
			return null;
		}
	}

	private async ensureFolder(dir: string): Promise<void> {
		if (!dir) {
			return;
		}
		const segments = dir.split('/').filter(Boolean);
		let current = '';
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			const exists = await this.opts.vault.adapter.exists(current);
			if (!exists) {
				await this.opts.vault.adapter.mkdir(current);
			}
		}
	}
}
