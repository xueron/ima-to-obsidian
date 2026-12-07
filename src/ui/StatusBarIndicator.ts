/**
 * 状态栏进度指示器。
 *
 * 这是旧插件最直接的缺口（两个参考实现都没有 addStatusBarItem）。
 * 设计目标：同步期间在状态栏持续显示「阶段 + 进度 + 当前笔记」，
 * 点击可查看详情，空闲时显示上次同步结果摘要。
 */

import { Platform, setIcon, type Plugin } from 'obsidian';
import { PHASE_LABEL, type SyncProgress, type SyncResult } from '../sync/types';

export class StatusBarIndicator {
	/**
	 * 移动端没有状态栏：`addStatusBarItem()` 在手机版上不可用。
	 * manifest 声明 `isDesktopOnly: false`，所以这里必须容忍拿不到元素，
	 * 所有渲染方法退化成空操作，而不是在 onload 阶段直接抛错导致插件装不上。
	 */
	private readonly el: HTMLElement | null;
	private progress: SyncProgress | null = null;

	constructor(plugin: Plugin, onActivate: () => void) {
		this.el = Platform.isMobileApp ? null : plugin.addStatusBarItem();
		if (this.el === null) {
			return;
		}
		this.el.addClass('ima-sync-status');
		this.el.style.cursor = 'pointer';
		this.el.setAttribute('aria-label', 'IMA 同步');
		this.el.addEventListener('click', () => onActivate());
		this.renderIdle('IMA 未同步');
	}

	/** 更新进度 */
	update(progress: SyncProgress): void {
		this.progress = progress;
		const el = this.el;
		if (el === null) {
			return;
		}
		const label = PHASE_LABEL[progress.phase] ?? progress.phase;
		const total = progress.total > 0 ? progress.total : progress.done;
		const counter = total > 0 ? ` ${progress.done}/${total}` : '';
		const folder = progress.currentFolder ? ` · ${progress.currentFolder}` : '';
		const title = progress.current ? ` · ${truncate(progress.current, 28)}` : '';

		el.empty();
		el.removeClass('is-error', 'is-active', 'is-done');

		if (progress.phase === 'done') {
			el.addClass('is-done');
			setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), 'check-circle');
		} else if (progress.phase === 'error') {
			el.addClass('is-error');
			setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), 'alert-circle');
		} else if (
			progress.phase === 'idle' ||
			progress.phase === 'cancelled'
		) {
			setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), 'cloud');
		} else {
			el.addClass('is-active');
			setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), 'refresh-cw');
		}

		el.createSpan({
			cls: 'ima-sync-status-text',
			text: `${label}${counter}${folder}${title}`,
		});
		el.setAttribute(
			'aria-label',
			`${label}${counter}${folder}${title}`.trim(),
		);
	}

	/** 同步结束后的摘要 */
	showResult(result: SyncResult): void {
		const el = this.el;
		if (el === null) {
			return;
		}
		el.empty();
		el.removeClass('is-active', 'is-error');
		const icon = result.phase === 'error' ? 'alert-circle' : 'check-circle';
		el.toggleClass('is-error', result.phase === 'error');
		el.toggleClass('is-done', result.phase !== 'error');
		setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), icon);
		const text =
			result.phase === 'error'
				? `IMA 同步失败`
				: `IMA 新建 ${result.created} · 更新 ${result.updated} · 图片 ${result.imagesDownloaded}`;
		el.createSpan({ cls: 'ima-sync-status-text', text });
		el.setAttribute('aria-label', text);
	}

	renderIdle(text: string): void {
		const el = this.el;
		if (el === null) {
			return;
		}
		el.empty();
		el.removeClass('is-active', 'is-error', 'is-done');
		setIcon(el.createSpan({ cls: 'ima-sync-status-icon' }), 'cloud');
		el.createSpan({ cls: 'ima-sync-status-text', text });
		el.setAttribute('aria-label', text);
	}

	destroy(): void {
		this.el?.remove();
	}

	get current(): SyncProgress | null {
		return this.progress;
	}
}

const truncate = (value: string, max: number): string =>
	value.length <= max ? value : `${value.slice(0, max - 1)}…`;
