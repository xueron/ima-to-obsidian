/**
 * 端到端接线测试：加载真实插件类，走 onload + triggerSync 的完整路径。
 *
 * 单元测试只覆盖引擎；这里验证的是「接线」——设置能否从 data.json 读出、
 * 同步状态能否落盘并影响第二轮、结果能否汇总、命令/状态栏是否注册。
 * 这些错一处，插件在 Obsidian 里就是不可用的。
 *
 * 真实 API 会撞限频，所以注入确定性假 client；其余全部走真实代码。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeAdapter, FakeVault, notices, openedModals, Platform } from './mock-obsidian';

// Node 里没有 window，插件用到了 window.setTimeout/setInterval
const g = globalThis as unknown as Record<string, unknown>;
if (typeof g.window === 'undefined') {
	g.window = {
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		clearTimeout: (id: number) => clearTimeout(id),
		setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
		clearInterval: (id: number) => clearInterval(id),
	};
}

const MANIFEST = { id: 'ima-to-obsidian', dir: '.obsidian/plugins/ima-to-obsidian' };

interface Api {
	onload(): Promise<void>;
	onunload(): void;
	triggerSync(): Promise<void>;
	settings: Record<string, unknown>;
	client: unknown;
}

async function boot(adapter: FakeAdapter, data: Record<string, unknown>): Promise<Api> {
	await adapter.write(`${MANIFEST.dir}/data.json`, JSON.stringify(data));
	const vault = new FakeVault(adapter);
	const { default: ImaSyncPlugin } = await import('../src/main');
	const plugin = new (ImaSyncPlugin as never as new (app: unknown, manifest: unknown) => Api)(
		{ vault },
		MANIFEST,
	);
	await plugin.onload();
	return plugin;
}

function fakeClient(list: { id: string; title: string; folder: string }[], body: string) {
	return {
		hasCredentials: () => true,
		async listNotebooks() {
			return [{ folder_id: 'f1', name: '会议纪要', note_number: '2' }];
		},
		async listAllNotes(onBatch?: (n: unknown[], t: number) => void) {
			const notes = list.map((item) => ({
				note_id: item.id,
				title: item.title,
				create_time: '2026-01-01 00:00:00',
				modify_time: '2026-01-02 00:00:00',
				note_ext_info: { folder_id: 'f1', folder_name: item.folder },
			}));
			onBatch?.(notes, notes.length);
			return notes;
		},
		async getNoteContent() {
			return body;
		},
		async getMediaInfo() {
			return { url: '', headers: {} };
		},
	};
}

const mdFiles = (adapter: FakeAdapter): string[] =>
	[...adapter.files.keys()].filter((p) => p.endsWith('.md')).sort();

test('加载插件：设置从 data.json 读出，缺失项回落默认', async () => {
	const adapter = new FakeAdapter();
	const api = await boot(adapter, { clientId: 'cid', apiKey: 'key' });

	assert.equal(api.settings.clientId, 'cid');
	assert.equal(api.settings.syncRootPath, 'IMA', '未写的字段应取默认值');
	assert.equal(api.settings.splitByNotebook, true);

	api.onunload();
});

test('完整同步一轮：分目录落盘 + 状态写盘 + 打开报告', async () => {
	const adapter = new FakeAdapter();
	const api = await boot(adapter, {
		clientId: 'cid',
		apiKey: 'key',
		downloadImages: false,
	});
	api.client = fakeClient(
		[
			{ id: 'n1', title: '甲笔记', folder: '会议纪要' },
			{ id: 'n2', title: '乙笔记', folder: '会议纪要' },
		],
		'# 正文\n内容',
	);

	await api.triggerSync();

	assert.deepEqual(mdFiles(adapter), [
		'IMA/Notes/会议纪要/乙笔记.md',
		'IMA/Notes/会议纪要/甲笔记.md',
	]);

	const statePath = `${MANIFEST.dir}/sync-state.json`;
	assert.ok(await adapter.exists(statePath), '状态文件必须落盘');
	const state = JSON.parse(await adapter.read(statePath)) as {
		notes: Record<string, { path: string }>;
	};
	assert.equal(Object.keys(state.notes).length, 2);
	assert.equal(state.notes.n1?.path, 'IMA/Notes/会议纪要/甲笔记.md');

	assert.ok(openedModals.length > 0, '应弹出同步报告');
	api.onunload();
});

test('第二轮同步不产生副本（跨进程重启也能保持）', async () => {
	const adapter = new FakeAdapter();
	const cfg = { clientId: 'cid', apiKey: 'key', downloadImages: false };

	// 第一轮
	const first = await boot(adapter, cfg);
	first.client = fakeClient([{ id: 'n1', title: '甲笔记', folder: '会议纪要' }], '# 正文');
	await first.triggerSync();
	first.onunload();
	assert.equal(mdFiles(adapter).length, 1);

	// 第二轮：全新实例，靠磁盘上的 sync-state.json 认路径
	const second = await boot(adapter, cfg);
	second.client = fakeClient([{ id: 'n1', title: '甲笔记', folder: '会议纪要' }], '# 正文');
	await second.triggerSync();
	second.onunload();

	assert.equal(mdFiles(adapter).length, 1, '重启后仍不能产生副本');
});

test('缺少凭据时不发请求', async () => {
	const adapter = new FakeAdapter();
	const before = notices.length;
	const api = await boot(adapter, { syncRootPath: 'IMA' });
	await api.triggerSync();

	assert.ok(
		notices.slice(before).some((n) => n.includes('Client ID')),
		'应提示先填凭据',
	);
	assert.equal(mdFiles(adapter).length, 0, '不应写任何文件');
	api.onunload();
});

test('重置状态后重新同步会更新而不是新建', async () => {
	const adapter = new FakeAdapter();
	const cfg = { clientId: 'cid', apiKey: 'key', downloadImages: false };
	const api = await boot(adapter, cfg);
	api.client = fakeClient([{ id: 'n1', title: '甲笔记', folder: '会议纪要' }], '# 正文');
	await api.triggerSync();
	assert.equal(mdFiles(adapter).length, 1);

	// 清空状态表，模拟用户点「重置」
	const statePath = `${MANIFEST.dir}/sync-state.json`;
	await adapter.write(statePath, JSON.stringify({ version: 1, lastSyncAt: 0, notes: {}, media: {} }));

	await api.triggerSync();
	assert.equal(mdFiles(adapter).length, 1, '重置后也不能产生副本');
	api.onunload();
});

test('移动端：没有状态栏也不能加载失败', async () => {
	const adapter = new FakeAdapter();
	Platform.isMobileApp = true;
	try {
		const api = await boot(adapter, { clientId: 'cid', apiKey: 'key', downloadImages: false });
		api.client = fakeClient([{ id: 'n1', title: '甲笔记', folder: '会议纪要' }], '# 正文');
		// 状态栏渲染应整体退化为空操作，同步本身仍然可用
		await api.triggerSync();
		assert.deepEqual(mdFiles(adapter), ['IMA/Notes/会议纪要/甲笔记.md']);
		api.onunload();
	} finally {
		Platform.isMobileApp = false;
	}
});
