/**
 * obsidian 模块的最小 mock，仅用于在 Node 里跑引擎逻辑测试。
 * 不是完整实现，只提供 SyncEngine / ImageResolver 实际用到的那些成员。
 */

export class TFile {
	path: string;
	name: string;
	basename: string;
	extension: string;
	constructor(path: string) {
		this.path = path;
		this.name = path.split('/').pop() ?? path;
		const dot = this.name.lastIndexOf('.');
		this.extension = dot >= 0 ? this.name.slice(dot + 1) : '';
		this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
	}
}

export class TFolder {
	path: string;
	name: string;
	children: (TFile | TFolder)[] = [];
	constructor(path: string) {
		this.path = path;
		this.name = path.split('/').pop() ?? path;
	}
}

/** 内存文件系统，模拟 Obsidian Vault 的读/写/建目录语义 */
export class FakeAdapter {
	files = new Map<string, string>();
	binaries = new Map<string, ArrayBuffer>();
	folders = new Set<string>(['']);

	async exists(path: string): Promise<boolean> {
		return this.files.has(path) || this.folders.has(path);
	}

	async read(path: string): Promise<string> {
		const content = this.files.get(path);
		if (content === undefined) {
			throw new Error(`ENOENT: ${path}`);
		}
		return content;
	}

	async write(path: string, data: string): Promise<void> {
		this.files.set(path, data);
		this.ensureParents(path);
	}

	async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		this.binaries.set(path, data);
		this.ensureParents(path);
	}

	async mkdir(path: string): Promise<void> {
		this.folders.add(path);
	}

	private ensureParents(path: string): void {
		const parts = path.split('/');
		parts.pop();
		let current = '';
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			this.folders.add(current);
		}
	}
}

export class FakeVault {
	adapter: FakeAdapter;
	constructor(adapter: FakeAdapter) {
		this.adapter = adapter;
	}

	getAbstractFileByPath(path: string): TFile | TFolder | null {
		if (this.adapter.files.has(path)) {
			return new TFile(path);
		}
		if (this.adapter.folders.has(path) && path !== '') {
			const folder = new TFolder(path);
			// 填充 children，供 findByIdentity 遍历目录使用
			const prefix = `${path}/`;
			for (const key of this.adapter.files.keys()) {
				if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
					folder.children.push(new TFile(key));
				}
			}
			return folder;
		}
		return null;
	}

	async read(file: TFile): Promise<string> {
		return this.adapter.read(file.path);
	}

	async create(path: string, content: string): Promise<TFile> {
		if (this.adapter.files.has(path)) {
			throw new Error(`File already exists: ${path}`);
		}
		await this.adapter.write(path, content);
		return new TFile(path);
	}

	async modify(file: TFile, content: string): Promise<void> {
		await this.adapter.write(file.path, content);
	}

	async createFolder(path: string): Promise<void> {
		await this.adapter.mkdir(path);
	}

	async delete(file: TFile): Promise<void> {
		this.adapter.files.delete(file.path);
	}

	async trash(file: TFile): Promise<void> {
		this.adapter.files.delete(file.path);
	}
}

export const normalizePath = (path: string): string =>
	path.replace(/\/+/g, '/').replace(/^\/|\/$/g, '');

/** 测试里不会真的发请求；图片下载由用例自行注入 client 的返回值 */
export const requestUrl = async (): Promise<{
	status: number;
	text: string;
	arrayBuffer: ArrayBuffer;
	headers: Record<string, string>;
}> => {
	throw new Error('requestUrl 不应在逻辑测试中被调用');
};

/** 平台信息替身：用例可改写 isMobileApp 来验证移动端降级路径 */
export const Platform = {
	isDesktop: true,
	isMobile: false,
	isMobileApp: false,
	isDesktopApp: true,
};

export const notices: string[] = [];
export const openedModals: unknown[] = [];

export class Notice {
	constructor(public message: string) {
		notices.push(message);
	}
}

/** 极简 DOM 替身，覆盖 StatusBarIndicator 用到的那几个 API */
export class FakeEl {
	children: FakeEl[] = [];
	classes = new Set<string>();
	text = '';
	style: Record<string, string> = {};
	constructor(public tag = 'div') {}
	createEl(tag: string, opts?: { text?: string; cls?: string }): FakeEl {
		const el = new FakeEl(tag);
		if (opts?.text) el.text = opts.text;
		if (opts?.cls) el.classes.add(opts.cls);
		this.children.push(el);
		return el;
	}
	createDiv(opts?: { text?: string; cls?: string }): FakeEl {
		return this.createEl('div', opts);
	}
	createSpan(opts?: { text?: string; cls?: string }): FakeEl {
		return this.createEl('span', opts);
	}
	empty(): void {
		this.children = [];
	}
	addClass(...cls: string[]): void {
		for (const c of cls) this.classes.add(c);
	}
	removeClass(...cls: string[]): void {
		for (const c of cls) this.classes.delete(c);
	}
	toggleClass(cls: string, on: boolean): void {
		if (on) this.classes.add(cls);
		else this.classes.delete(cls);
	}
	setAttribute(): void {}
	append(): void {}
	addEventListener(): void {}
	remove(): void {}
	get textContent(): string {
		return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
	}
}

/** 无副作用的图标设置：只记录被设置过什么 */
export const setIcon = (el: FakeEl, icon: string): void => {
	el.classes.add(`icon-${icon}`);
};

export class Modal {
	app: unknown;
	contentEl = new FakeEl();
	constructor(app: unknown) {
		this.app = app;
	}
	open(): void {
		openedModals.push(this);
		this.onOpen();
	}
	close(): void {
		this.onClose();
	}
	onOpen(): void {}
	onClose(): void {}
}

export class PluginSettingTab {
	app: unknown;
	containerEl = new FakeEl();
	constructor(app: unknown, public plugin: unknown) {
		this.app = app;
	}
	display(): void {}
}

export class Setting {
	constructor(public containerEl: unknown) {}
	setName(): this {
		return this;
	}
	setDesc(): this {
		return this;
	}
	setHeading(): this {
		return this;
	}
	addText(cb: (t: unknown) => unknown): this {
		const chain = {
			setPlaceholder: () => chain,
			setValue: () => chain,
			onChange: () => chain,
			inputEl: {} as Record<string, string>,
		};
		cb(chain);
		return this;
	}
	addToggle(cb: (t: unknown) => unknown): this {
		const chain = { setValue: () => chain, onChange: () => chain };
		cb(chain);
		return this;
	}
	addDropdown(cb: (d: unknown) => unknown): this {
		const chain = { addOption: () => chain, setValue: () => chain, onChange: () => chain };
		cb(chain);
		return this;
	}
	addButton(cb: (b: unknown) => unknown): this {
		const chain = {
			setButtonText: () => chain,
			setCta: () => chain,
			setWarning: () => chain,
			setDisabled: () => chain,
			onClick: () => chain,
		};
		cb(chain);
		return this;
	}
}

/** 宿主 Plugin 基类的替身：只需要提供插件 onload 里实际调用的那些方法 */
export class Plugin {
	app: { vault: FakeVault };
	manifest: { id: string; dir: string };

	constructor(app: unknown, manifest: unknown) {
		this.app = app as { vault: FakeVault };
		this.manifest = manifest as { id: string; dir: string };
	}

	async loadData(): Promise<unknown> {
		const adapter = this.app.vault.adapter;
		const path = `${this.manifest.dir}/data.json`;
		if (!(await adapter.exists(path))) {
			return null;
		}
		return JSON.parse(await adapter.read(path));
	}

	async saveData(data: unknown): Promise<void> {
		await this.app.vault.adapter.write(
			`${this.manifest.dir}/data.json`,
			JSON.stringify(data),
		);
	}

	addRibbonIcon(): FakeEl {
		return new FakeEl();
	}
	addCommand(): unknown {
		return { id: 'mock' };
	}
	addSettingTab(): void {}
	addStatusBarItem(): FakeEl {
		// 真实宿主在移动端会抛错，这里照做，否则「移动端降级」用例是空的
		if (Platform.isMobileApp) {
			throw new Error('addStatusBarItem is not available on mobile');
		}
		return new FakeEl();
	}
	register(): void {}
	registerInterval(): void {}
}
