/**
 * IMA OpenAPI 的响应类型定义。
 *
 * 注意：笔记 API（note/v1）用 `code`/`msg`，知识库 API（wiki/v1）历史上用
 * `retcode`/`errmsg`，这里统一做兼容，避免只判断一种字段导致漏判错误。
 */

export interface ImaEnvelope<T> {
	code?: number;
	msg?: string;
	retcode?: number;
	errmsg?: string;
	data?: T;
	request_id?: string;
}

/** list_notebook 返回的笔记本 */
export interface ImaFolder {
	folder_id: string;
	name: string;
	create_time?: string;
	modify_time?: string;
	note_number?: string;
	parent_folder_id?: string;
	/** 0=用户自建 1=全部笔记 2=未分类 */
	folder_type?: number;
}

export interface ImaFolderListData {
	note_folder_infos?: ImaFolder[];
	note_book_list?: ImaFolder[];
	next_cursor?: string;
	is_end?: boolean;
}

/** list_note 返回的笔记条目 */
export interface ImaNote {
	note_id: string;
	title: string;
	summary?: string;
	create_time?: string;
	modify_time?: string;
	cover_image?: string;
	note_ext_info?: {
		folder_id?: string;
		folder_name?: string;
	};
}

export interface ImaNoteListData {
	note_book_list?: ImaNote[];
	next_cursor?: string;
	is_end?: boolean;
}

export interface ImaNoteContentData {
	content?: string;
}

export interface ImaMediaInfoData {
	media_type?: number;
	url_info?: {
		url?: string;
		headers?: Record<string, string>;
	};
}

/** 归一化后的错误对象 */
export interface ImaError extends Error {
	code: number;
	/** 是否为可重试的限频类错误 */
	retryable: boolean;
}

/** 限频/配额相关的错误码 */
export const RATE_LIMIT_CODES = new Set([
	200005, // 请求超量，请明日再试
	20002, // apiKey 超过最大限频
	110021, // 请求频控（知识库）
]);

/** 鉴权失败 */
export const AUTH_ERROR_CODES = new Set([20004]);

/** 非作者本人，无法读取正文 */
export const NOT_AUTHOR_CODE = 210005;

/**
 * 「今日额度已耗尽」型限频的特征文案。
 *
 * 实测 IMA 的 200005 有两种性质完全不同的情况：
 *  - 瞬时 QPS 超限：稍等就能恢复，值得重试
 *  - 当日额度耗尽（`请求超量，请明日再试`）：重试 100 次也不会成功，
 *    只会把时间耗在退避上
 * 这里把后者单独识别出来，遇到就立刻失败并计入熔断，不做退避重试。
 * 这样同步 472 篇时不会在明知无望的请求上耗掉十几分钟。
 */
export const HARD_QUOTA_MSG_PATTERNS = [/明日/, /当天/, /daily\s*(limit|quota)/i];

export const RATE_LIMIT_MSG_PATTERNS = [
	/请求超量/i,
	/请明日再试/i,
	/超过最大限频/i,
	/请求频控/i,
	/频率/i,
	/限流/i,
	/rate\s*limit/i,
	/too\s+many\s+requests/i,
	/throttl/i,
	/quota/i,
];
