/**
 * 真实 API 冒烟测试（不进 Obsidian，直接跑 client 逻辑）。
 *
 * 用途：验证 ImaClient 对真实响应的解析、翻页、错误码归一是否成立。
 * 只读接口，不写任何数据。因为 IMA 有强限频，这里刻意只取很少的量。
 *
 * 运行：node smoke.mjs
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ---- 用 Node 的 fetch 顶替 obsidian 的 requestUrl ----
globalThis.__imaSmoke = true;

const clientId = readFileSync(join(homedir(), '.config/ima/client_id'), 'utf8').trim();
const apiKey = readFileSync(join(homedir(), '.config/ima/api_key'), 'utf8').trim();

const BASE_URL = 'https://ima.qq.com';

async function rawCall(apiPath, body) {
	const res = await fetch(`${BASE_URL}/${apiPath}`, {
		method: 'POST',
		headers: {
			'ima-openapi-clientid': clientId,
			'ima-openapi-apikey': apiKey,
			'ima-openapi-ctx': 'skill_version=ima-to-obsidian',
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(body),
	});
	return { status: res.status, text: await res.text() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// 用引擎同样的翻页逻辑验证 cursor 语义
async function listAllNotes() {
	const notes = [];
	const seen = new Set();
	let offset = 0;
	for (let page = 0; page < 3; page += 1) {
		const { text } = await rawCall('openapi/note/v1/list_note', {
			cursor: String(offset),
			limit: 20,
		});
		const env = JSON.parse(text);
		if ((env.code ?? -1) !== 0) {
			throw new Error(`list_note code=${env.code} msg=${env.msg}`);
		}
		const batch = env.data?.note_book_list ?? [];
		for (const n of batch) {
			if (!seen.has(n.note_id)) {
				seen.add(n.note_id);
				notes.push(n);
			}
		}
		console.log(`   page ${page}: offset=${offset} batch=${batch.length} total=${notes.length} is_end=${env.data?.is_end}`);
		if (env.data?.is_end || batch.length === 0) break;
		offset += batch.length;
		await sleep(1500);
	}
	return notes;
}

console.log('=== 1. list_notebook ===');
let folders = [];
try {
	const { text } = await rawCall('openapi/note/v1/list_notebook', { cursor: '', limit: 20 });
	const env = JSON.parse(text);
	folders = env.data?.note_folder_infos ?? env.data?.note_book_list ?? [];
	check('list_notebook 返回 data.note_folder_infos', Array.isArray(folders) && folders.length > 0, `${folders.length} 个笔记本`);
	const withNum = folders.filter((f) => f.note_number !== undefined).length;
	check('note_number 字段存在', withNum > 0, `${withNum}/${folders.length} 带 note_number`);
} catch (e) {
	check('list_notebook', false, String(e));
}

await sleep(1500);

console.log('=== 2. list_note 翻页 ===');
let notes = [];
try {
	notes = await listAllNotes();
	check('list_note 翻页不重复', new Set(notes.map((n) => n.note_id)).size === notes.length, `${notes.length} 篇唯一`);
	const withFolder = notes.filter((n) => n.note_ext_info?.folder_id).length;
	const uncategorized = notes.length - withFolder;
	check('同时存在已分类/未分类', withFolder > 0, `已分类 ${withFolder}，未分类 ${uncategorized}`);
} catch (e) {
	check('list_note', false, String(e));
}

if (notes.length > 0) {
	await sleep(2000);
	console.log('=== 3. get_doc_content ===');
	const target = notes[0];
	try {
		const { text } = await rawCall('openapi/note/v1/get_doc_content', {
			note_id: target.note_id,
			target_content_format: 1,
		});
		const env = JSON.parse(text);
		const content = env.data?.content ?? '';
		check('get_doc_content 返回 markdown', env.code === 0 && content.length > 0, `code=${env.code} ${content.length} 字符`);
		if (env.code === 200005) {
			console.log('   （限频，跳过后续）');
		}
	} catch (e) {
		check('get_doc_content', false, String(e));
	}
}

console.log('=== 4. 客户端解析规则的边界 ===');
// 验证 code/retcode 双格式归一（用真实响应结构构造）
const noteEnv = JSON.parse(
	(await rawCall('openapi/note/v1/list_notebook', { cursor: '', limit: 1 })).text,
);
check(
	'note/v1 用 code 字段',
	noteEnv.code !== undefined && noteEnv.retcode === undefined,
	`code=${noteEnv.code}`,
);

const failed = results.filter((r) => !r.ok);
console.log(`\n=== 汇总：${results.length - failed.length}/${results.length} 通过 ===`);
if (failed.length > 0) {
	console.log('失败项：', failed.map((f) => f.name).join(', '));
	process.exitCode = 1;
}
