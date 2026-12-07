/** 通用确认弹窗 */
import { Modal, Setting, type App } from 'obsidian';

export class ConfirmModal extends Modal {
	private readonly title: string;
	private readonly message: string;
	private readonly onConfirm: () => void | Promise<void>;

	constructor(app: App, title: string, message: string, onConfirm: () => void | Promise<void>) {
		super(app);
		this.title = title;
		this.message = message;
		this.onConfirm = onConfirm;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.title });
		contentEl.createEl('p', { text: this.message });

		new Setting(contentEl)
			.addButton((btn) => btn.setButtonText('取消').onClick(() => this.close()))
			.addButton((btn) =>
				btn
					.setButtonText('确定')
					.setDestructive()
					.onClick(async () => {
						this.close();
						await this.onConfirm();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
