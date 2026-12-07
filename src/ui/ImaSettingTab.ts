/**
 * 设置页。
 *
 * 采用 Obsidian 1.13.0 的声明式设置 API（`getSettingDefinitions`）：
 *  - 返回非空数组后，Obsidian 按定义渲染，并把每一项索引进**全局设置搜索**；
 *  - 普通控件用 `control: { type, key }` 声明，值经
 *    `getControlValue(key)` / `setControlValue(key, value)` 读写；
 *  - 密码框、按钮、动态文本等命令式内容用 `render(setting)` 兜底。
 *
 * 因为走了声明式渲染，`display()` 不再需要（Obsidian 1.13+ 会跳过它），
 * manifest 的 `minAppVersion` 也相应提到 1.13.0。
 */

import {
	PluginSettingTab,
	Setting,
	type App,
	type SettingDefinitionItem,
	type SettingGroupItem,
} from 'obsidian';
import type ImaSyncPlugin from '../main';
import type { SyncDeleteMode } from '../settings';
import { ConfirmModal } from './ConfirmModal';

/** 笔记本勾选行的 key 前缀，避免与 settings 字段名撞车 */
const FOLDER_KEY_PREFIX = 'folder:';

/** 只有这些 key 需要写库后联动副作用 */
const CREDENTIAL_KEYS = new Set(['clientId', 'apiKey']);

export class ImaSettingTab extends PluginSettingTab {
	private plugin: ImaSyncPlugin;

	constructor(app: App, plugin: ImaSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			this.authGroup(),
			this.syncGroup(),
			this.folderGroup(),
			this.maintenanceGroup(),
		];
	}

	// ===== 控件值读写：框架按 key 调用 =====

	override getControlValue(key: string): unknown {
		if (key.startsWith(FOLDER_KEY_PREFIX)) {
			const folderId = key.slice(FOLDER_KEY_PREFIX.length);
			return this.plugin.settings.folders[folderId]?.enabled ?? false;
		}
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		if (key.startsWith(FOLDER_KEY_PREFIX)) {
			const folderId = key.slice(FOLDER_KEY_PREFIX.length);
			const entry = this.plugin.settings.folders[folderId];
			if (entry) {
				entry.enabled = Boolean(value);
				await this.plugin.saveSettings();
			}
			return;
		}

		(this.plugin.settings as unknown as Record<string, unknown>)[key] =
			this.normalizeControlValue(key, value);
		await this.plugin.saveSettings();

		// 注意：这里**不能**调 update()/refreshDomState()——框架会在 Promise
		// resolve 之后自己重渲染，手动再调一次会和它的刷新叠加成递归。
		if (CREDENTIAL_KEYS.has(key)) {
			// 凭据变了必须重建客户端，否则后续同步仍用旧 key
			this.plugin.refreshClient();
		} else if (key === 'syncIntervalMinutes') {
			this.plugin.applySchedule();
		}
	}

	/** 控件给的是 unknown，按 key 归一化成 settings 的真实类型 */
	private normalizeControlValue(key: string, value: unknown): unknown {
		switch (key) {
			case 'syncRootPath':
				return String(value).trim() || 'IMA';
			case 'clientId':
			case 'apiKey':
				return String(value).trim();
			case 'syncIntervalMinutes': {
				const parsed = Number(value);
				return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
			}
			case 'syncDeleteMode': {
				// 下拉框给的是字符串，收窄成受支持的取值；未知值回落到最保守的 keep，
				// 避免上游改了 options 之后这里静默写入一个引擎不认识的模式。
				const mode = String(value);
				const picked: SyncDeleteMode =
					mode === 'delete' || mode === 'mark-deleted' ? mode : 'keep';
				return picked;
			}
			default:
				// toggle 给的就是 boolean，其余原样写入
				return value;
		}
	}

	// ===== 1. IMA 认证 =====

	private authGroup(): SettingDefinitionItem {
		return {
			type: 'group',
			heading: 'IMA 认证',
			items: [
				{
					name: 'Client ID',
					desc: 'IMA OpenAPI 的 Client ID，在 IMA 客户端 → 设置 → Claw 中获取。',
					control: {
						type: 'text',
						key: 'clientId',
						placeholder: '例如 3f2a...',
					},
				},
				{
					// 密码框没有声明式控件（secret 类型要 1.13.2+ 才有），用 render 兜底
					name: 'API Key',
					desc: '与 Client ID 配对使用，保存后不会明文回显。',
					render: (setting: Setting) => {
						setting.addText((text) => {
							text.inputEl.type = 'password';
							text
								.setPlaceholder('粘贴 API Key')
								.setValue(this.plugin.settings.apiKey)
								.onChange(async (value) => {
									this.plugin.settings.apiKey = value.trim();
									await this.plugin.saveSettings();
									this.plugin.refreshClient();
								});
						});
					},
				},
				{
					name: '测试连接',
					desc: '验证凭据是否可用，并读取笔记本列表。',
					render: (setting: Setting) => {
						setting.addButton((btn) =>
							btn.setButtonText('测试').onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText('测试中…');
								try {
									await this.plugin.testConnection();
								} finally {
									btn.setDisabled(false);
									btn.setButtonText('测试');
								}
							}),
						);
					},
				},
			],
		};
	}

	// ===== 2. 同步设置 =====

	private syncGroup(): SettingDefinitionItem {
		return {
			type: 'group',
			heading: '同步设置',
			items: [
				{
					name: '同步根目录',
					desc: '所有同步内容放在这个目录下（相对 vault 根）。',
					control: { type: 'text', key: 'syncRootPath', placeholder: 'IMA' },
				},
				{
					name: '按笔记本分文件夹',
					desc: '开启后每篇笔记按它所属的 IMA 笔记本放进子目录；关闭则全部平铺。',
					control: { type: 'toggle', key: 'splitByNotebook' },
				},
				{
					name: '同步「未分类」笔记',
					desc: 'IMA 里不属于任何笔记本的笔记（folder_id 为空）。这类笔记无法通过「勾选笔记本」筛选到，关掉就会漏同步。',
					control: { type: 'toggle', key: 'syncUncategorized' },
				},
				{
					name: '下载图片到本地',
					desc: '把正文里的远程图片下载到附件目录并改写为本地链接。IMA 的图片链接带过期签名，不下载会失效。',
					control: { type: 'toggle', key: 'downloadImages' },
				},
				{
					name: '内容未变则跳过写入',
					desc: '减少不必要的磁盘写入和同步冲突。',
					control: { type: 'toggle', key: 'skipUnchanged' },
				},
				{
					name: '云端删除时',
					desc: 'IMA 中已删除的笔记，本地如何处理。',
					control: {
						type: 'dropdown',
						key: 'syncDeleteMode',
						options: {
							keep: '保留本地文件',
							'mark-deleted': '标记为已删除',
							delete: '删除本地文件',
						},
					},
				},
				{
					name: '自动同步间隔',
					desc: '单位分钟，0 表示不自动同步。',
					control: { type: 'number', key: 'syncIntervalMinutes', placeholder: '0', min: 0, step: 1 },
				},
				{
					name: '启动后自动同步',
					control: { type: 'toggle', key: 'syncOnStartup' },
				},
			],
		};
	}

	// ===== 3. 笔记本勾选 =====

	private folderGroup(): SettingDefinitionItem {
		const folders = Object.values(this.plugin.settings.folders).sort((a, b) =>
			a.folderName.localeCompare(b.folderName),
		);

		const items: SettingGroupItem[] = [
			{
				name: '刷新笔记本列表',
				desc: '重新从 IMA 读取笔记本；已勾选的项按 folderId 保留。',
				render: (setting: Setting) => {
					setting.addButton((btn) =>
						btn.setButtonText('刷新').onClick(async () => {
							await this.plugin.refreshFolders();
							// 列表结构变了，必须让框架重建一次定义（不是值刷新）
							this.update();
						}),
					);
				},
			},
		];

		if (folders.length === 0) {
			items.push({
				name: '还没有笔记本信息',
				desc: '请先测试连接或点「刷新」。',
			});
		} else {
			for (const folder of folders) {
				items.push({
					name: folder.folderName || folder.folderId,
					id: `${FOLDER_KEY_PREFIX}${folder.folderId}`,
					control: { type: 'toggle', key: `${FOLDER_KEY_PREFIX}${folder.folderId}` },
				});
			}
		}

		return {
			type: 'group',
			heading: '同步哪些笔记本',
			items,
		};
	}

	// ===== 4. 维护 =====

	private maintenanceGroup(): SettingDefinitionItem {
		return {
			type: 'group',
			heading: '维护',
			items: [
				{
					name: '立即同步',
					render: (setting: Setting) => {
						setting.addButton((btn) =>
							btn.setButtonText('开始同步').onClick(async () => {
								await this.plugin.triggerSync();
							}),
						);
					},
				},
				{
					name: '重置同步状态',
					desc: '清空本地状态表，下次同步会重新比对全部笔记（不会删除笔记文件）。',
					render: (setting: Setting) => {
						setting.addButton((btn) =>
							btn.setButtonText('重置').onClick(() => {
								const modal = new ConfirmModal(
									this.app,
									'重置同步状态',
									'清空同步状态表。下次同步会重新比对全部笔记，但不会删除任何文件。继续吗？',
									async () => {
										await this.plugin.resetState();
									},
								);
								modal.open();
							}),
						);
					},
				},
				{
					name: '调试日志',
					desc: '在开发者控制台输出详细日志（console.debug）。',
					control: { type: 'toggle', key: 'debugLog' },
				},
			],
		};
	}
}
