// A resident agent's permissions (#1068), through the two optional commands of its registration: one
// lists them, one changes a single switch. Nothing is kept here: every read asks the agent, and
// whether a change still fits is the agent's to judge, by the revision the page saw. No name, reason
// or subject is ever logged.
import { ABILITY_KEY, PERMISSION_ID_MAX, type ResidentPermission, type ResidentPermissionChange, type ResidentPermissionResult, type ResidentPermissions, type ResidentSubject } from '../board/resident-permissions.ts';
import { runCommand } from './external.ts';
import { listRegistrations, noteResidentAction, ResidentError, type Registration } from './residents.ts';

const LIST_TIMEOUT_MS = 5_000;
const LIST_MAX_BYTES = 1024 * 1024;
const SET_TIMEOUT_MS = 10_000;
const SET_MAX_BYTES = 64 * 1024;
const REASON_MAX = 200;
const RESULTS = ['changed', 'unchanged', 'conflict', 'refused'] as const;

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
function bad(): never {
	throw new Error('回報的格式不符');
}
const cut = (text: string, max: number) => [...text.trim()].slice(0, max).join('');
const reasonOf = (value: unknown): string | null => (value === null || value === undefined ? null : typeof value === 'string' ? cut(value, REASON_MAX) || null : bad());
const idOf = (value: unknown): string => (typeof value === 'string' && value !== '' && value.length <= PERMISSION_ID_MAX ? value : bad());
const keyOf = (value: unknown): string => (typeof value === 'string' && ABILITY_KEY.test(value) ? value : bad());

function answerOf(text: string): Record<string, unknown> {
	let data: Record<string, unknown> | null = null;
	try {
		data = record(JSON.parse(text));
	} catch {
		// Not JSON: not the format.
	}
	if (!data) return bad();
	if (data.version !== 1) throw new Error('回報的版本不是 1');
	return data;
}

function parseSubject(value: unknown): ResidentSubject {
	const item = record(value) ?? bad();
	if (typeof item.name !== 'string' || typeof item.tail !== 'string' || (item.kind !== 'person' && item.kind !== 'group')) return bad();
	const abilities = Object.entries(record(item.abilities) ?? bad()).map(([key, each]): [string, ResidentPermission] => {
		const cell = record(each) ?? bad();
		if (typeof cell.on !== 'boolean' || typeof cell.can_change !== 'boolean') return bad();
		return [keyOf(key), { on: cell.on, canChange: cell.can_change, reason: reasonOf(cell.reason) }];
	});
	return {
		ref: idOf(item.ref),
		name: cut(item.name, 80) || '（沒有名稱）',
		tail: cut(item.tail, 8),
		kind: item.kind,
		revision: idOf(item.revision),
		problem: reasonOf(item.problem),
		abilities: Object.fromEntries(abilities)
	};
}

/** The permissions of an answer (version 1); throws when any of it does not follow the format. */
function parsePermissions(text: string): ResidentPermissions {
	const data = answerOf(text);
	if (!Array.isArray(data.abilities) || !Array.isArray(data.subjects)) return bad();
	const abilities = data.abilities.map((value) => {
		const item = record(value) ?? bad();
		const label = typeof item.label === 'string' ? cut(item.label, 40) : '';
		return { key: keyOf(item.key), label: label || bad() };
	});
	const subjects = data.subjects.map(parseSubject);
	if (new Set(abilities.map(({ key }) => key)).size !== abilities.length) return bad();
	if (new Set(subjects.map(({ ref }) => ref)).size !== subjects.length) return bad();
	if (subjects.some((subject) => abilities.some(({ key }) => !Object.hasOwn(subject.abilities, key)))) return bad();
	return { abilities, subjects };
}

/** What a change's answer says; throws when it is not the format, or is not about that change. */
function parseResult(text: string, change: ResidentPermissionChange): ResidentPermissionResult {
	const data = answerOf(text);
	const result = RESULTS.find((each) => each === data.result) ?? bad();
	const subject = data.subject === null || data.subject === undefined ? null : parseSubject(data.subject);
	if (subject && subject.ref !== change.ref) return bad();
	if (subject && (result === 'changed' || result === 'unchanged') && subject.abilities[change.ability]?.on !== change.on) return bad();
	return { result, reason: reasonOf(data.reason), subject };
}

export interface ResidentPermissionStore {
	/** The permissions as the agent lists them now. */
	read(id: string): Promise<ResidentPermissions>;
	/** Hands one switch to the agent. */
	set(id: string, change: ResidentPermissionChange, source: string): Promise<ResidentPermissionResult>;
}

export function createResidentPermissions(options: { stateDir: string; now: () => number }): ResidentPermissionStore {
	const { stateDir, now } = options;

	/** The two commands of a registration that has both: either alone gives no permissions. */
	function commands(id: string): Required<Pick<Registration, 'permissionsCommand' | 'setPermissionCommand'>> {
		const { permissionsCommand, setPermissionCommand } = listRegistrations(stateDir).find((listed) => listed.id === id)?.entry ?? {};
		if (!permissionsCommand || !setPermissionCommand) throw new ResidentError(404, '這個常駐 Agent 沒有提供權限。');
		return { permissionsCommand, setPermissionCommand };
	}

	return {
		async read(id) {
			const [program, ...args] = commands(id).permissionsCommand;
			const run = await runCommand([program], args, { timeoutMs: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BYTES, killGroup: true });
			// The command's own words are not repeated: they may hold what the board must not show.
			if (run.failure) throw new ResidentError(502, run.ended === 'timeout' ? '超過 5 秒沒回應' : run.ended === 'too-large' ? '回報超過 1 MB' : '指令執行失敗');
			try {
				return parsePermissions(run.stdout);
			} catch (error) {
				throw new ResidentError(502, (error as Error).message);
			}
		},
		async set(id, change, source) {
			const [program, ...args] = commands(id).setPermissionCommand;
			const { requestId, ref, ability, on, revision } = change;
			const run = await runCommand([program], args, {
				timeoutMs: SET_TIMEOUT_MS,
				maxBuffer: SET_MAX_BYTES,
				killGroup: true,
				input: JSON.stringify({ version: 1, request_id: requestId, ref, ability, on, revision })
			});
			let answer: ResidentPermissionResult = { result: 'unknown', reason: null, subject: null };
			if (run.ended === 'not-started') answer = { result: 'refused', reason: '權限指令無法執行', subject: null };
			else if (!run.failure) {
				try {
					answer = parseResult(run.stdout, change);
				} catch {
					// It may have been changed all the same: not known.
				}
			}
			const failed = { changed: null, unchanged: null, conflict: '狀態已不同', refused: '沒有接受', unknown: '結果不明' }[answer.result];
			noteResidentAction(stateDir, { time: new Date(now()).toISOString(), resident: id, action: on ? '開啟權限' : '關閉權限', ok: failed === null, reason: failed, source });
			return answer;
		}
	};
}
