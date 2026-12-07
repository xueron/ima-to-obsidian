/**
 * 限频熔断的测试。
 *
 * 这是从实测里得出的最重要的一条约束：`get_doc_content` 连续返 200005 时，
 * 继续硬试只会烧光额度。熔断必须真的生效，且不能把「无权限」这类
 * 不可重试错误也算进熔断条件（否则一篇非本人笔记会误停整轮同步）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeAdapter, FakeVault } from './mock-obsidian';
import { SyncEngine } from '../src/sync/engine';
import { ImaApiError } from '../src/api/client';
import { DEFAULT_SETTINGS, DEFAULT_STATE } from '../src/settings';
import type { ImaNote } from '../src/api/types';

/** 构造 client：按 noteId 决定抛哪种错 */
function failingClient(
	notes: ImaNote[],
	behavior: (noteId: string) => string | Error,
	folders: { folder_id: string; name: string }[],
) {
	return {
		async listNotebooks() {
			return folders;
		},
		async listAllNotes(onBatch?: (n: ImaNote[], t: number) => void) {
			onBatch?.(notes, notes.length);
			return notes;
		},
		async getNoteContent(noteId: string) {
			const result = behavior(noteId);
			if (result instanceof Error) {
				throw result;
			}
			return result;
		},
		async getMediaInfo() {
			return { url: '', headers: {} };
		},
	} as never;
}

const notes = (count: number): ImaNote[] =>
	Array.from({ length: count }, (_, i) => ({
		note_id: `n${i + 1}`,
		title: `笔记${i + 1}`,
		create_time: '2026-01-01 00:00:00',
		modify_time: '2026-01-02 00:00:00',
		note_ext_info: { folder_id: 'f1', folder_name: '甲' },
	}));

function run(
	list: ImaNote[],
	behavior: (noteId: string) => string | Error,
): { result: Promise<import('../src/sync/types').SyncResult>; adapter: FakeAdapter } {
	const adapter = new FakeAdapter();
	const vault = new FakeVault(adapter);
	const engine = new SyncEngine({
		app: { vault } as never,
		client: failingClient(list, behavior, [{ folder_id: 'f1', name: '甲' }]),
		settings: { ...DEFAULT_SETTINGS, downloadImages: false },
		state: { ...DEFAULT_STATE, notes: {}, media: {} },
		onProgress: () => undefined,
		persistState: async () => undefined,
	});
	return { result: engine.run(), adapter };
}

test('连续限频触发熔断，剩余笔记留待下次', async () => {
	const { result } = run(notes(10), () => new ImaApiError('请求超量，请明日再试', 200005, true));
	const r = await result;

	assert.equal(r.pausedForRateLimit, true, '应标记为限频中止');
	assert.equal(r.failed, 3, '只应尝试到阈值为止');
	assert.equal(r.skipped, 7, '剩余 7 篇应计为跳过（留待下次），而不是失败');
});

test('限频中断后仍保留已同步的笔记', async () => {
	let count = 0;
	const { result, adapter } = run(notes(10), () => {
		count += 1;
		// 前 2 篇成功，之后全是限频
		if (count <= 2) {
			return `正文 ${count}`;
		}
		return new ImaApiError('请求超量', 200005, true);
	});
	const r = await result;

	assert.equal(r.created, 2, '成功的 2 篇必须落盘');
	assert.equal(r.pausedForRateLimit, true);
	const files = [...adapter.files.keys()].filter((p) => p.endsWith('.md'));
	assert.equal(files.length, 2, '磁盘上应恰好有 2 个文件');
});

test('无权限错误不触发熔断（否则一篇非本人笔记会停掉整轮）', async () => {
	const { result } = run(
		notes(6),
		() => new ImaApiError('该笔记不是当前 API Key 账号创建，无法读取正文', 210005, false),
	);
	const r = await result;

	assert.equal(r.pausedForRateLimit, false, '210005 不应熔断');
	assert.equal(r.failed, 6, '应逐篇尝试完全部');
	assert.equal(r.skipped, 0);
});

test('限频与无权限混合：只有连续限频才熔断', async () => {
	let count = 0;
	const { result } = run(notes(8), () => {
		count += 1;
		// 交替：限频、限频、无权限、限频、限频、限频 → 第 6 篇处连续 3 次限频
		if (count === 3) {
			return new ImaApiError('无权限', 210005, false);
		}
		return new ImaApiError('请求超量', 200005, true);
	});
	const r = await result;

	assert.equal(r.pausedForRateLimit, true);
	// 计到第 6 篇时连续限频计数达到 3（第 4、5、6 篇）
	assert.equal(r.failed, 6, '应在第 6 篇后熔断');
	assert.equal(r.skipped, 2);
});
