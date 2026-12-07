/**
 * 同步报告弹窗。
 *
 * 旧插件同步完只在控制台打日志，用户完全不知道发生了什么。
 * 这里把结果做成可读的清单：分项计数 + 失败/跳过明细（带原因），
 * 让「到底哪里出了问题」不再需要翻 devtools。
 */

import { Modal, Setting, type App } from 'obsidian';
import type { SyncResult } from '../sync/types';

export class SyncReportModal extends Modal {
	private readonly result: SyncResult;

	constructor(app: App, result: SyncResult) {
		super(app);
		this.result = result;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('ima-sync-report');

		const durationSec = Math.max(
			0,
			Math.round((this.result.finishedAt - this.result.startedAt) / 1000),
		);

		contentEl.createEl('h2', {
			text: this.result.phase === 'error' ? 'IMA 同步失败' : 'IMA 同步完成',
		});

		if (this.result.error) {
			contentEl.createEl('p', {
				text: this.result.error,
				cls: 'ima-sync-report-error',
			});
		}
		if (this.result.cancelled) {
			contentEl.createEl('p', {
				text: '同步已被手动取消，已完成的文件保留。',
				cls: 'ima-sync-report-warn',
			});
		}
		if (this.result.pausedForRateLimit) {
			contentEl.createEl('p', {
				cls: 'ima-sync-report-warn',
				text:
					'IMA 接口限频，本轮已提前结束。已同步的笔记都已保存，剩下的下次同步会接着拉，不会从头再来。' +
					'（限频是 IMA 侧按 API Key 计的，通常要等一段时间才恢复。）',
			});
		}

		const grid = contentEl.createDiv({ cls: 'ima-sync-report-grid' });
		const addStat = (label: string, value: number | string, cls = ''): void => {
			const cell = grid.createDiv({ cls: `ima-sync-stat ${cls}` });
			cell.createDiv({ cls: 'ima-sync-stat-value', text: String(value) });
			cell.createDiv({ cls: 'ima-sync-stat-label', text: label });
		};
		addStat('新建', this.result.created, 'is-new');
		addStat('更新', this.result.updated, 'is-updated');
		addStat('未变', this.result.unchanged);
		addStat('失败', this.result.failed, this.result.failed > 0 ? 'is-failed' : '');
		addStat('跳过', this.result.skipped, this.result.skipped > 0 ? 'is-warn' : '');
		addStat('删除', this.result.deleted);
		addStat('图片', this.result.imagesDownloaded, 'is-image');

		contentEl.createEl('p', {
			cls: 'ima-sync-report-meta',
			text: `云端 ${this.result.remoteCount} 篇 · 笔记本 ${this.result.folderCount} 个 · 耗时 ${durationSec}s`,
		});

		if (this.result.failures.length > 0) {
			contentEl.createEl('h3', { text: `失败明细（${this.result.failures.length}）` });
			const list = contentEl.createDiv({ cls: 'ima-sync-report-list' });
			for (const item of this.result.failures) {
				const row = list.createDiv({ cls: 'ima-sync-report-row is-failed' });
				row.createEl('strong', { text: item.title });
				row.createEl('span', { cls: 'ima-sync-report-folder', text: ` · ${item.folderName}` });
				row.createDiv({ cls: 'ima-sync-report-reason', text: item.reason ?? '未知原因' });
			}
		}

		if (this.result.skips.length > 0) {
			contentEl.createEl('h3', { text: `跳过明细（${this.result.skips.length}）` });
			const list = contentEl.createDiv({ cls: 'ima-sync-report-list' });
			for (const item of this.result.skips) {
				const row = list.createDiv({ cls: 'ima-sync-report-row is-skipped' });
				row.createEl('strong', { text: item.title });
				row.createEl('span', { cls: 'ima-sync-report-folder', text: ` · ${item.folderName}` });
				row.createDiv({ cls: 'ima-sync-report-reason', text: item.reason ?? '已跳过' });
			}
		}

		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText('关闭')
				.setCta()
				.onClick(() => this.close()),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
