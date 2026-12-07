/**
 * 设置页。
 *
 * 走经典 `display()` 渲染。声明式 API（`getSettingDefinitions`）虽然能被
 * 全局设置搜索索引，但它的控件值读写回调与动态列表混用时容易和框架的
 * 自动重渲染叠加成递归，这里选择更稳的命令式写法。
 */

import { PluginSettingTab, Setting, type App } from 'obsidian';
import type ImaSyncPlugin from '../main';
import type { SyncDeleteMode } from '../settings';
import { ConfirmModal } from './ConfirmModal';

export class ImaSettingTab extends PluginSettingTab {
	private plugin: ImaSyncPlugin;

	constructor(app: App, plugin: ImaSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass('ima-sync-settings');

		this.renderAuth(containerEl);
		this.renderSync(containerEl);
		this.renderFolders(containerEl);
		this.renderAdvanced(containerEl);
	}

	/** 1.13+ 的声明式定义（可选实现，供全局设置搜索索引） */

	private renderAuth(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('IMA 认证').setHeading();

		new Setting(containerEl)
			.setName('Client ID')
			.setDesc('IMA OpenAPI 的 Client ID，在 IMA 客户端 → 设置 → Claw 中获取。')
			.addText((text) =>
				text
					.setPlaceholder('例如 3f2a...')
					.setValue(this.plugin.settings.clientId)
					.onChange(async (value) => {
						this.plugin.settings.clientId = value.trim();
						await this.plugin.saveSettings();
						// 凭据变了必须重建客户端，否则后续同步仍用旧 key
						this.plugin.refreshClient();
					}),
			);

		new Setting(containerEl)
			.setName('API Key')
			.setDesc('与 Client ID 配对使用，保存后不会明文回显。')
			.addText((text) => {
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

		new Setting(containerEl)
			.setName('测试连接')
			.setDesc('验证凭据是否可用，并读取笔记本列表。')
			.addButton((btn) =>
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
	}

	private renderSync(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('同步设置').setHeading();

		new Setting(containerEl)
			.setName('同步根目录')
			.setDesc('所有同步内容放在这个目录下（相对 vault 根）。')
			.addText((text) =>
				text
					.setPlaceholder('IMA')
					.setValue(this.plugin.settings.syncRootPath)
					.onChange(async (value) => {
						this.plugin.settings.syncRootPath = value.trim() || 'IMA';
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('按笔记本分文件夹')
			.setDesc('开启后每篇笔记按它所属的 IMA 笔记本放进子目录；关闭则全部平铺。')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.splitByNotebook).onChange(async (value) => {
					this.plugin.settings.splitByNotebook = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('同步「未分类」笔记')
			.setDesc(
				'IMA 里不属于任何笔记本的笔记（folder_id 为空）。这类笔记无法通过「勾选笔记本」筛选到，关掉就会漏同步。',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncUncategorized).onChange(async (value) => {
					this.plugin.settings.syncUncategorized = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('下载图片到本地')
			.setDesc(
				'把正文里的远程图片下载到附件目录并改写为本地链接。IMA 的图片链接带过期签名，不下载会失效。',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.downloadImages).onChange(async (value) => {
					this.plugin.settings.downloadImages = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('内容未变则跳过写入')
			.setDesc('减少不必要的磁盘写入和同步冲突。')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.skipUnchanged).onChange(async (value) => {
					this.plugin.settings.skipUnchanged = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName('云端删除时')
			.setDesc('IMA 中已删除的笔记，本地如何处理。')
			.addDropdown((dropdown) =>
				dropdown
					.addOption('keep', '保留本地文件')
					.addOption('mark-deleted', '标记为已删除')
					.addOption('delete', '删除本地文件')
					.setValue(this.plugin.settings.syncDeleteMode)
					.onChange(async (value) => {
						this.plugin.settings.syncDeleteMode = value as SyncDeleteMode;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('自动同步间隔')
			.setDesc('单位分钟，0 表示不自动同步。')
			.addText((text) => {
				text.inputEl.type = 'number';
				text
					.setPlaceholder('0')
					.setValue(String(this.plugin.settings.syncIntervalMinutes))
					.onChange(async (value) => {
						const parsed = Number(value);
						this.plugin.settings.syncIntervalMinutes =
							Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
						await this.plugin.saveSettings();
						this.plugin.applySchedule();
					});
			});

		new Setting(containerEl)
			.setName('启动后自动同步')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
					this.plugin.settings.syncOnStartup = value;
					await this.plugin.saveSettings();
				}),
			);
	}

	private renderFolders(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName('同步哪些笔记本')
			.setDesc('取消勾选的笔记本不会被同步。点「刷新」可重新读取云端列表。')
			.addButton((btn) =>
				btn.setButtonText('刷新').onClick(async () => {
					await this.plugin.refreshFolders();
					this.display();
				}),
			);

		const folders = Object.values(this.plugin.settings.folders);
		if (folders.length === 0) {
			containerEl.createEl('p', {
				cls: 'ima-sync-hint',
				text: '还没有笔记本信息，请先测试连接或点「刷新」。',
			});
			return;
		}

		for (const folder of folders.sort((a, b) => a.folderName.localeCompare(b.folderName))) {
			new Setting(containerEl)
				.setName(folder.folderName || folder.folderId)
				.addToggle((toggle) =>
					toggle.setValue(folder.enabled).onChange(async (value) => {
						const entry = this.plugin.settings.folders[folder.folderId];
						if (entry) {
							entry.enabled = value;
							await this.plugin.saveSettings();
						}
					}),
				);
		}
	}

	private renderAdvanced(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('维护').setHeading();

		new Setting(containerEl)
			.setName('立即同步')
			.addButton((btn) =>
				btn.setButtonText('开始同步').onClick(async () => {
					await this.plugin.triggerSync();
				}),
			);

		new Setting(containerEl)
			.setName('重置同步状态')
			.setDesc('清空本地状态表，下次同步会重新比对全部笔记（不会删除笔记文件）。')
			.addButton((btn) =>
				btn.setButtonText('重置').onClick(async () => {
					const modal = new ConfirmModal(
						this.app,
						'重置同步状态',
						'清空同步状态表。下次同步会重新比对全部笔记，但不会删除任何文件。继续吗？',
						async () => {
							await this.plugin.resetState();
							this.display();
						},
					);
					modal.open();
				}),
			);

		new Setting(containerEl)
			.setName('调试日志')
			.setDesc('在开发者控制台输出详细日志。')
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.debugLog).onChange(async (value) => {
					this.plugin.settings.debugLog = value;
					await this.plugin.saveSettings();
				}),
			);
	}
}
