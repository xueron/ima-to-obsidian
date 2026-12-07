/**
 * 插件入口。
 *
 * 这个插件是 ima-sync 的重写版，只针对旧版的三个问题做设计：
 *  1. 状态不可见 → 状态栏常驻进度 + 同步完成弹报告 + 可随时中断
 *  2. 笔记重复   → 持久化状态表 + frontmatter 双重身份，同篇笔记永远落同一路径
 *  3. 不分文件夹 → 按 `note_ext_info.folder_name` 分目录，未分类单独成目录
 *
 * 状态与设置分开持久化：设置写在 data.json，同步状态写插件目录下的 sync-state.json。
 * 这样每同步一篇笔记刷新进度时，不会反复重写整份设置。
 */

import { Notice, Plugin, normalizePath } from 'obsidian';
import { ImaApiError, ImaClient } from './api/client';
import type { ImaFolder } from './api/types';
import { DEFAULT_SETTINGS, DEFAULT_STATE, type ImaSyncSettings, type SyncState } from './settings';
import { SyncEngine } from './sync/engine';
import type { SyncResult } from './sync/types';
import { ImaSettingTab } from './ui/ImaSettingTab';
import { StatusBarIndicator } from './ui/StatusBarIndicator';
import { SyncReportModal } from './ui/SyncReportModal';
import { joinPath } from './utils/path';

const STATE_FILE = 'sync-state.json';

export default class ImaSyncPlugin extends Plugin {
	settings: ImaSyncSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = { ...DEFAULT_STATE };

	private statusBar: StatusBarIndicator | null = null;
	private engine: SyncEngine | null = null;
	private abortController: AbortController | null = null;
	private client: ImaClient | null = null;
	private stateWriteTimer: number | null = null;
	private scheduleTimer: number | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		await this.loadState();

		this.statusBar = new StatusBarIndicator(this, () => this.showLastReport());

		this.addRibbonIcon('refresh-cw', 'IMA 同步', () => {
			void this.triggerSync();
		});

		this.addCommand({
			id: 'sync-now',
			name: '立即同步',
			callback: () => void this.triggerSync(),
		});

		this.addCommand({
			id: 'cancel-sync',
			name: '取消同步',
			callback: () => this.cancelSync(),
		});

		this.addCommand({
			id: 'show-report',
			name: '查看上次同步报告',
			callback: () => this.showLastReport(),
		});

		this.addSettingTab(new ImaSettingTab(this.app, this));

		this.applySchedule();

		if (this.settings.syncOnStartup) {
			// 延后一点，避免和 Obsidian 自身的启动任务抢资源
			this.registerTimeout(() => {
				void this.triggerSync();
			}, 5_000);
		}
	}

	onunload(): void {
		this.cancelSync();
		this.clearStateWriteTimer();
		if (this.scheduleTimer !== null) {
			window.clearInterval(this.scheduleTimer);
			this.scheduleTimer = null;
		}
		this.statusBar?.destroy();
		this.statusBar = null;
	}

	// ===== 持久化 =====

	async loadSettings(): Promise<void> {
		const raw = (await this.loadData()) as Partial<ImaSyncSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});
		// folders 是嵌套对象，浅合并可能拿到脏数据，这里兜底
		if (typeof this.settings.folders !== 'object' || this.settings.folders === null) {
			this.settings.folders = {};
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private statePath(): string {
		const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		return normalizePath(joinPath(dir, STATE_FILE));
	}

	private async loadState(): Promise<void> {
		try {
			const path = this.statePath();
			const adapter = this.app.vault.adapter;
			if (!(await adapter.exists(path))) {
				this.state = { ...DEFAULT_STATE, notes: {}, media: {} };
				return;
			}
			const text = await adapter.read(path);
			const parsed = JSON.parse(text) as Partial<SyncState>;
			this.state = {
				version: parsed.version ?? DEFAULT_STATE.version,
				lastSyncAt: parsed.lastSyncAt ?? 0,
				notes: parsed.notes ?? {},
				media: parsed.media ?? {},
			};
		} catch (error) {
			this.debug(`读取同步状态失败，按空状态处理：${String(error)}`);
			this.state = { ...DEFAULT_STATE, notes: {}, media: {} };
		}
	}

	/** 状态文件延后合批写入：同步循环里每篇都改 state，不能每篇都写盘 */
	private scheduleStateWrite(): void {
		if (this.stateWriteTimer !== null) {
			return;
		}
		this.stateWriteTimer = window.setTimeout(() => {
			this.stateWriteTimer = null;
			void this.persistState();
		}, 1_500);
	}

	private async persistState(): Promise<void> {
		try {
			await this.app.vault.adapter.write(
				this.statePath(),
				JSON.stringify(this.state, null, '\t'),
			);
		} catch (error) {
			this.debug(`写入同步状态失败：${String(error)}`);
		}
	}

	private clearStateWriteTimer(): void {
		if (this.stateWriteTimer !== null) {
			window.clearTimeout(this.stateWriteTimer);
			this.stateWriteTimer = null;
		}
	}

	// ===== 客户端 =====

	private getClient(): ImaClient {
		// 凭据变了就重建，避免用户改了设置却仍用旧 key
		if (this.client === null) {
			this.client = new ImaClient({
				clientId: this.settings.clientId,
				apiKey: this.settings.apiKey,
				onDebug: (message) => this.debug(message),
			});
		}
		return this.client;
	}

	/** 设置里改了凭据后调用，强制下次重建客户端 */
	refreshClient(): void {
		this.client = null;
	}

	// ===== 同步 =====

	async triggerSync(): Promise<void> {
		if (this.engine) {
			new Notice('IMA 同步正在进行中');
			return;
		}
		if (!this.settings.clientId || !this.settings.apiKey) {
			new Notice('请先在设置中填写 IMA 的 Client ID 与 API Key');
			return;
		}

		this.abortController = new AbortController();
		const engine = new SyncEngine({
			app: this.app,
			client: this.getClient(),
			settings: this.settings,
			state: this.state,
			onProgress: (progress) => this.statusBar?.update(progress),
			onDebug: (message) => this.debug(message),
			signal: this.abortController.signal,
			// 引擎每篇都会调用；这里只排一次合批写盘，避免同步 500 篇就写 500 次文件
			persistState: () => {
				this.scheduleStateWrite();
				return Promise.resolve();
			},
		});
		this.engine = engine;

		try {
			const result = await engine.run();
			this.lastResult = result;
			this.statusBar?.showResult(result);
			if (result.phase === 'error') {
				new Notice(`IMA 同步失败：${result.error ?? '未知错误'}`);
			}
			new SyncReportModal(this.app, result).open();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`IMA 同步异常：${message}`);
			this.debug(`同步异常：${String(error)}`);
		} finally {
			this.engine = null;
			this.abortController = null;
			this.clearStateWriteTimer();
			await this.persistState();
			await this.saveSettings();
		}
	}

	cancelSync(): void {
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
	}

	private lastResult: SyncResult | null = null;

	private showLastReport(): void {
		if (this.lastResult) {
			new SyncReportModal(this.app, this.lastResult).open();
			return;
		}
		new Notice('还没有同步记录，先执行一次同步吧');
	}

	// ===== 设置页调用的能力 =====

	async testConnection(): Promise<void> {
		this.refreshClient();
		const client = this.getClient();
		if (!client.hasCredentials()) {
			new Notice('请先填写 Client ID 与 API Key');
			return;
		}
		try {
			const folders = await client.listNotebooks();
			await this.mergeFolders(folders);
			const count = folders.reduce((sum, f) => sum + Number(f.note_number ?? 0), 0);
			new Notice(`连接成功：${folders.length} 个笔记本，约 ${count} 篇笔记`);
		} catch (error) {
			const message =
				error instanceof ImaApiError ? error.message : error instanceof Error ? error.message : String(error);
			new Notice(`连接失败：${message}`);
			this.debug(`测试连接失败：${String(error)}`);
		}
	}

	async refreshFolders(): Promise<void> {
		this.refreshClient();
		try {
			const folders = await this.getClient().listNotebooks();
			await this.mergeFolders(folders);
			await this.saveSettings();
			new Notice(`已刷新 ${folders.length} 个笔记本`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`刷新笔记本失败：${message}`);
		}
	}

	/** 合并云端笔记本列表：保留已有勾选，新增默认启用 */
	private async mergeFolders(folders: ImaFolder[]): Promise<void> {
		for (const folder of folders) {
			const existing = this.settings.folders[folder.folder_id];
			if (existing) {
				existing.folderName = folder.name;
			} else {
				this.settings.folders[folder.folder_id] = {
					folderId: folder.folder_id,
					folderName: folder.name,
					enabled: true,
				};
			}
		}
	}

	async resetState(): Promise<void> {
		this.state = { ...DEFAULT_STATE, notes: {}, media: {} };
		await this.persistState();
		new Notice('同步状态已重置，下次同步会重新比对全部笔记');
	}

	applySchedule(): void {
		if (this.scheduleTimer !== null) {
			window.clearInterval(this.scheduleTimer);
			this.scheduleTimer = null;
		}
		const minutes = this.settings.syncIntervalMinutes;
		if (!Number.isFinite(minutes) || minutes <= 0) {
			return;
		}
		this.scheduleTimer = window.setInterval(
			() => {
				void this.triggerSync();
			},
			Math.max(1, minutes) * 60_000,
		);
		this.registerInterval(this.scheduleTimer);
	}

	// ===== 杂项 =====

	debug(message: string): void {
		if (this.settings.debugLog) {
			// eslint-disable-next-line no-console
			console.log(`[ima-to-obsidian] ${message}`);
		}
	}

	/** Obsidian 没有 setTimeout 的注册 API，这里自己包一层以便卸载时清理 */
	private timeouts = new Set<number>();

	private registerTimeout(fn: () => void, ms: number): void {
		const id = window.setTimeout(() => {
			this.timeouts.delete(id);
			fn();
		}, ms);
		this.timeouts.add(id);
		this.register(() => {
			if (this.timeouts.has(id)) {
				window.clearTimeout(id);
				this.timeouts.delete(id);
			}
		});
	}
}
