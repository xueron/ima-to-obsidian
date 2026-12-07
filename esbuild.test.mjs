import esbuild from 'esbuild';
import { rmSync, readdirSync } from 'node:fs';

const outdir = '.test-build';
rmSync(outdir, { recursive: true, force: true });

const entries = readdirSync('tests').filter((f) => f.endsWith('.test.ts'));
if (entries.length === 0) {
	throw new Error('tests/ 下没有找到 *.test.ts');
}

await esbuild.build({
	entryPoints: entries.map((f) => `tests/${f}`),
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node20',
	outdir,
	outExtension: { '.js': '.mjs' },
	alias: { obsidian: './tests/mock-obsidian.ts' },
	logLevel: 'warning',
});
