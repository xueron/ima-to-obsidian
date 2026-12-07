/**
 * 同步引擎的行为测试。
 *
 * 目标不是覆盖率，而是把用户提的三个问题变成可断言的用例：
 *  问题2「笔记重复」→ 反复同步同一批笔记，文件数不能增长
 *  问题3「不分文件夹」→ 笔记必须落在各自笔记本的目录下
 *  问题1「状态不可见」→ 进度必须逐篇回调，结果计数必须自洽
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeAdapter, FakeVault } from './mock-obsidian';
import { SyncEngine } from '../src/sync/engine';
import { DEFAULT_SETTINGS, DEFAULT_STATE, type ImaSyncSettings, type SyncState } from '../src/settings';
import type { ImaNote } from '../src/api/types';
import type { SyncProgress } from '../src/sync/types';

interface FakeNote extends ImaNote {
	body: string;
}

/** 构造一个假 client：只实现引擎用到的方法 */
function makeClient(notes: FakeNote[], folders: { folder_id: string; name: string }[]) {
	return {
		async listNotebooks() {
			return folders;
		},
		async listAllNotes(onBatch?: (notes: ImaNote[], total: number) => void) {
			onBatch?.(notes, notes.length);
			return notes;
		},
		async getNoteContent(noteId: string) {
			const note = notes.find((n) => n.note_id === noteId);
			if (!note) {
				throw new Error(`no such note ${noteId}`);
			}
			return note.body;
		},
		async getMediaInfo() {
			return { url: '', headers: {} };
		},
	} as never;
}

function makeNote(id: string, title: string, folderId: string, folderName: string, body: string): FakeNote {
	return {
		note_id: id,
		title,
		create_time: '2026-01-01 00:00:00',
		modify_time: '2026-01-02 00:00:00',
		note_ext_info: { folder_id: folderId, folder_name: folderName },
		body,
	};
}

interface Harness {
	engine: SyncEngine;
	adapter: FakeAdapter;
	vault: FakeVault;
	state: SyncState;
	settings: ImaSyncSettings;
	progress: SyncProgress[];
	mdFiles: () => string[];
}

function harness(notes: FakeNote[], folders: { folder_id: string; name: string }[]): Harness {
	const adapter = new FakeAdapter();
	const vault = new FakeVault(adapter);
	const state: SyncState = { ...DEFAULT_STATE, notes: {}, media: {} };
	const settings: ImaSyncSettings = { ...DEFAULT_SETTINGS, downloadImages: false, folders: {} };
	const progress: SyncProgress[] = [];
	const engine = new SyncEngine({
		app: { vault } as never,
		client: makeClient(notes, folders) as never,
		settings,
		state,
		onProgress: (p) => progress.push(p),
		persistState: async () => undefined,
	});
	return {
		engine,
		adapter,
		vault,
		state,
		settings,
		progress,
		mdFiles: () => [...adapter.files.keys()].filter((p) => p.endsWith('.md')).sort(),
	};
}

test('问题3：笔记按笔记本分目录落盘', async () => {
	const notes = [
		makeNote('n1', '会议A', 'f1', '会议纪要', '# 会议A\n正文'),
		makeNote('n2', '日记B', 'f2', '工作日记', '# 日记B\n正文'),
		makeNote('n3', '散笔记C', '', '', '# 散笔记C\n正文'),
	];
	const folders = [
		{ folder_id: 'f1', name: '会议纪要' },
		{ folder_id: 'f2', name: '工作日记' },
	];
	const h = harness(notes, folders);
	const result = await h.engine.run();

	assert.equal(result.created, 3, '应新建 3 篇');
	assert.deepEqual(h.mdFiles(), [
		'IMA/Notes/会议纪要/会议A.md',
		'IMA/Notes/工作日记/日记B.md',
		'IMA/Notes/未分类/散笔记C.md',
	]);
});

test('问题2：同一批笔记重复同步不产生副本', async () => {
	const notes = [
		makeNote('n1', '会议A', 'f1', '会议纪要', '# 会议A\n正文'),
		makeNote('n2', '日记B', 'f2', '工作日记', '# 日记B\n正文'),
	];
	const folders = [
		{ folder_id: 'f1', name: '会议纪要' },
		{ folder_id: 'f2', name: '工作日记' },
	];
	const h = harness(notes, folders);

	await h.engine.run();
	const afterFirst = h.mdFiles();

	// 第二轮：把状态表清空，模拟「状态丢失」——这是旧插件最容易产生副本的场景
	h.state.notes = {};
	const second = await h.engine.run();
	const afterSecond = h.mdFiles();

	assert.deepEqual(afterSecond, afterFirst, '状态丢失后也不应新增文件');
	assert.equal(second.created, 0, '第二轮不应有新建');
	assert.equal(second.updated, 2, '第二轮应识别为原地更新');
	assert.equal(afterSecond.length, 2, '文件总数必须保持 2');
});

test('问题2b：标题重复但笔记不同，不能互相覆盖', async () => {
	const notes = [
		makeNote('n1', '周报', 'f1', '会议纪要', '# 周报\n第一份'),
		makeNote('n2', '周报', 'f1', '会议纪要', '# 周报\n第二份'),
	];
	const h = harness(notes, [{ folder_id: 'f1', name: '会议纪要' }]);
	const result = await h.engine.run();

	assert.equal(result.created, 2, '两篇都应落盘');
	const files = h.mdFiles();
	assert.equal(files.length, 2, '同名笔记应各占一个文件');
	// 两篇内容必须都还在
	const contents = files.map((p) => h.adapter.files.get(p) ?? '');
	assert.ok(
		contents.some((c) => c.includes('第一份')) && contents.some((c) => c.includes('第二份')),
		'两篇正文都必须保留，不能一篇覆盖另一篇',
	);
});

test('问题2c：标题改名后应原地更新，而不是新建', async () => {
	const folders = [{ folder_id: 'f1', name: '会议纪要' }];
	const original = [makeNote('n1', '旧标题', 'f1', '会议纪要', '# 正文\n内容')];
	const h = harness(original, folders);
	await h.engine.run();
	assert.deepEqual(h.mdFiles(), ['IMA/Notes/会议纪要/旧标题.md']);

	// 云端改名，且本地状态表被清空（最坏情况：只能靠 frontmatter 认身份）
	const renamed = [makeNote('n1', '新标题', 'f1', '会议纪要', '# 正文\n内容')];
	const h2 = harness(renamed, folders);
	// 复用第一轮的磁盘内容（文件 + 目录），但状态表为空
	h2.adapter.files = h.adapter.files;
	h2.adapter.folders = h.adapter.folders;
	h2.state.notes = {};
	await h2.engine.run();

	assert.deepEqual(h2.mdFiles(), ['IMA/Notes/会议纪要/旧标题.md'], '应复用带 ima_note_id 的旧文件');
});

test('问题1：进度逐篇回调且结果计数自洽', async () => {
	const notes = [
		makeNote('n1', 'A', 'f1', '甲', 'a'),
		makeNote('n2', 'B', 'f1', '甲', 'b'),
		makeNote('n3', 'C', 'f2', '乙', 'c'),
	];
	const h = harness(notes, [
		{ folder_id: 'f1', name: '甲' },
		{ folder_id: 'f2', name: '乙' },
	]);
	const result = await h.engine.run();

	const noteProgress = h.progress.filter((p) => p.phase === 'notes');
	assert.equal(noteProgress.length, 3, '每篇笔记都要有进度事件');
	assert.deepEqual(
		noteProgress.map((p) => p.done),
		[1, 2, 3],
		'done 计数必须递增',
	);
	assert.ok(
		noteProgress.every((p) => p.total === 3),
		'总数必须稳定为 3',
	);
	assert.ok(
		noteProgress.every((p) => p.currentFolder.length > 0),
		'每条进度都要带笔记本名',
	);

	assert.equal(result.created + result.updated + result.unchanged + result.failed, 3);
	assert.equal(result.phase, 'done');
	assert.ok(result.finishedAt >= result.startedAt);
});

test('内容未变时第二轮不重写文件', async () => {
	const notes = [makeNote('n1', 'A', 'f1', '甲', '正文')];
	const h = harness(notes, [{ folder_id: 'f1', name: '甲' }]);
	await h.engine.run();
	const second = await h.engine.run();
	assert.equal(second.unchanged, 1, '第二轮应判定未变');
	assert.equal(second.created + second.updated, 0, '不应重写');
});

test('勾选笔记本：只同步被勾选的', async () => {
	const notes = [
		makeNote('n1', 'A', 'f1', '甲', 'a'),
		makeNote('n2', 'B', 'f2', '乙', 'b'),
	];
	const folders = [
		{ folder_id: 'f1', name: '甲' },
		{ folder_id: 'f2', name: '乙' },
	];
	const adapter = new FakeAdapter();
	const vault = new FakeVault(adapter);
	const settings: ImaSyncSettings = {
		...DEFAULT_SETTINGS,
		downloadImages: false,
		folders: {
			f1: { folderId: 'f1', folderName: '甲', enabled: true },
			f2: { folderId: 'f2', folderName: '乙', enabled: false },
		},
	};
	const engine = new SyncEngine({
		app: { vault } as never,
		client: makeClient(notes, folders) as never,
		settings,
		state: { ...DEFAULT_STATE, notes: {}, media: {} },
		onProgress: () => undefined,
		persistState: async () => undefined,
	});
	await engine.run();
	const files = [...adapter.files.keys()].filter((p) => p.endsWith('.md'));
	assert.deepEqual(files, ['IMA/Notes/甲/A.md'], '只同步勾选的笔记本');
});

test('云端列表为空时拒绝删除', async () => {
	const adapter = new FakeAdapter();
	await adapter.write('IMA/Notes/甲/A.md', '---\nima_note_id: n1\n---\n正文');
	const vault = new FakeVault(adapter);
	const result = await new SyncEngine({
		app: { vault } as never,
		client: makeClient([], []) as never,
		settings: { ...DEFAULT_SETTINGS, downloadImages: false, syncDeleteMode: 'delete' },
		state: {
			...DEFAULT_STATE,
			notes: {
				n1: {
					noteId: 'n1',
					path: 'IMA/Notes/甲/A.md',
					title: 'A',
					folderId: 'f1',
					folderName: '甲',
					modifyTime: 0,
					bodyHash: '',
					syncedAt: 0,
				},
			},
			media: {},
		},
		onProgress: () => undefined,
		persistState: async () => undefined,
	}).run();

	assert.equal(result.deleted, 0, '空列表不能触发删除');
	assert.ok(adapter.files.has('IMA/Notes/甲/A.md'), '文件必须还在');
});
