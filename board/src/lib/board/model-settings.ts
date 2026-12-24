// The settings dialog's 模型 category (ouob-tw/LoopAgentTeams-work#1079): the host's model settings as
// hcom-spawn's `model_config.py` reports them, and what the page says when a change is refused.
// Client-safe: pages import it.

/** One alias or fixed use. */
export interface ModelItem {
	/** Its place in the settings file, `models.opus` or `uses.translate`: what a change names. */
	item: string;
	label: string;
	client: string;
	model: string;
	default: string;
	/** Set by the host's file rather than the skill's table. */
	overridden: boolean;
	/** The board's own environment variable that decides this one instead, with the model it gives. */
	fixedBy: { name: string; model: string } | null;
}

export type RouteKind = 'general' | 'claude' | 'codex' | 'unavailable';
export interface ModelRoute {
	steps: { alias: string; effort: string }[];
	overridden: boolean;
}

export interface ModelSettings {
	/** What a change must give back: the file it was made from. */
	version: string;
	path: string;
	/** What is wrong with the file; while there is anything, nothing can be saved. */
	problems: { line: number | null; message: string }[];
	/** What is in use instead of a file with problems. */
	instead: 'copy' | 'fallback' | null;
	/** Other things to know: a copy that could not be kept, a read that failed. */
	notices: string[];
	models: ModelItem[];
	uses: ModelItem[];
	routes: { task: string; kinds: Partial<Record<RouteKind, ModelRoute>> }[];
	/** The names each client's menus offer. */
	options: Record<string, string[]>;
}

/** `POST /api/model-settings`: a null model puts the item back to its default. */
export interface ModelChange {
	item: string;
	model: string | null;
	version: string;
}

/** Why a change was not saved. `code` is `model_config.py`'s, or `failed` when it gave no
 *  answer, `unread` when it saved but the settings could not be read again, `unanswered` when the
 *  board's own answer never came. */
export interface ModelRefusal {
	code: string;
	reason?: string;
	/** In the tool's or the client's own words. */
	message: string;
}

export const CLIENT_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'agy', openrouter: 'OpenRouter' };

export const TASK_LABELS: Record<string, string> = {
	frontend: '前端',
	'frontend-complex': '複雜前端',
	backend: '後端',
	'backend-complex': '複雜後端',
	mechanical: '機械性修改',
	security: '安全',
	review: '審查',
	qa: '驗收',
	'qa-sol': '驗收（登入情境）',
	'advisor-codex': 'Codex 參謀',
	'advisor-claude': 'Claude 參謀',
	'advisor-claude-unattended': 'Claude 參謀（無人模式）',
	analyst: '分析師'
};

const UNCONFIRMED: Record<string, string> = {
	quota: '額度不足',
	login: '登入失效',
	key: '金鑰無法使用',
	connection: '連線失敗',
	timeout: '等候逾時',
	missing: '找不到客戶端'
};

/** One sentence on why it was not saved; `detail` is the rest, for whoever wants it. */
export function refusalText({ code, reason, message }: ModelRefusal): { text: string; detail: string | null } {
	// The row already says which item it is.
	const said = message.replace(/^\[[^\]]*\] \S+?：/, '');
	switch (code) {
		case 'invalid':
		case 'unsupported_effort':
			return { text: `輸入不正確：${said}`, detail: null };
		case 'not_found':
			return { text: '模型不存在，或這個帳號無法使用。', detail: said };
		case 'unconfirmed':
			return { text: `目前無法確認模型是否存在：${UNCONFIRMED[reason ?? ''] ?? '原因不明'}。`, detail: said };
		case 'conflict':
			return { text: '檔案已被改過，已重新讀取，請再改一次。', detail: null };
		case 'write':
			return { text: '存檔失敗，無法寫入設定檔。', detail: said };
		case 'unread':
			return { text: '已存檔，但無法重新讀取設定。', detail: said };
		case 'unanswered':
			return { text: '沒有收到看板的回應，可能尚未存檔，請稍後重新確認。', detail: null };
		case 'broken':
			return { text: '設定檔有錯，請先修正。', detail: null };
		default:
			return { text: `存檔失敗：${said}`, detail: null };
	}
}

/** A route's steps with the efforts of one alias in a row joined: `opus medium high`. */
export function joinSteps(steps: ModelRoute['steps']): { alias: string; efforts: string[] }[] {
	const joined: { alias: string; efforts: string[] }[] = [];
	for (const { alias, effort } of steps) {
		const last = joined.at(-1);
		if (last?.alias === alias) last.efforts.push(effort);
		else joined.push({ alias, efforts: [effort] });
	}
	return joined;
}
