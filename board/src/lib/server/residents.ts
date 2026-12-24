// Resident agents (#1012): registrations kept one JSON file each in the board's state folder, their
// status read through the registered command and systemd, and pause, resume and restart. Only the
// host command registers or removes one: a registration holds commands the board runs.
import { accessSync, appendFileSync, constants, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { RESIDENT_RESULTS, type ResidentAction, type ResidentsSnapshot, type ResidentStatus, type ResidentView } from '../board/residents.ts';
import { runCommand } from './external.ts';
import { exceptionFields, log } from './log.ts';
import { ensureStateDir, writeJson } from './state-file.ts';

const STATUS_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 10_000;
const SYSTEMD_TIMEOUT_MS = 5_000;
const MAX_STATUS_BYTES = 64 * 1024;
const MAX_REGISTRATION_BYTES = 16 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9@_.-]{0,100}\.service$/;

export interface Registration {
	id: string;
	name: string;
	service: string;
	statusCommand: string[];
	pauseCommand: string[];
	resumeCommand: string[];
	/** Lists its conversations, and takes what the user says to it (#1034); without them the page has neither. */
	conversationsCommand?: string[];
	sendCommand?: string[];
	/** List what each person or group may use, and change one of it (#1068); the page needs both. */
	permissionsCommand?: string[];
	setPermissionCommand?: string[];
}

export const residentsDir = (stateDir: string) => join(stateDir, 'residents');
const actionsFile = (stateDir: string) => join(stateDir, 'resident-actions.jsonl');
const fileOf = (stateDir: string, id: string) => join(residentsDir(stateDir), `${id}.json`);

/** A registration's fields checked; throws with what is wrong, naming no path. */
export function parseRegistration(value: unknown): Registration {
	const data = record(value);
	if (!data) throw new Error('內容不是 JSON 物件');
	const { id, name, service } = data;
	if (typeof id !== 'string' || !ID.test(id)) throw new Error('id 要是 1 到 40 個小寫英數字或連字號');
	if (typeof name !== 'string' || !name.trim() || name.length > 40) throw new Error('name 要是 1 到 40 個字');
	if (typeof service !== 'string' || !SERVICE.test(service)) throw new Error('service 要是 .service 服務名稱');
	const command = (key: string) => {
		const argv = data[key];
		if (!Array.isArray(argv) || !argv.length || argv.length > 32 || argv.some((part) => typeof part !== 'string' || !part)) throw new Error(`${key} 要是非空的字串陣列`);
		if (!isAbsolute(argv[0] as string)) throw new Error(`${key} 的執行檔要寫完整路徑`);
		return argv as string[];
	};
	const optional = (key: 'conversationsCommand' | 'sendCommand' | 'permissionsCommand' | 'setPermissionCommand') => (data[key] === undefined ? {} : { [key]: command(key) });
	return {
		id,
		name: name.trim(),
		service,
		statusCommand: command('statusCommand'),
		pauseCommand: command('pauseCommand'),
		resumeCommand: command('resumeCommand'),
		...optional('conversationsCommand'),
		...optional('sendCommand'),
		...optional('permissionsCommand'),
		...optional('setPermissionCommand')
	};
}

/** The host command's add: the fields, that each program can be run and that systemd knows the user service. */
export async function addResident(stateDir: string, systemctl: string[], value: unknown): Promise<Registration> {
	const entry = parseRegistration(value);
	for (const argv of [entry.statusCommand, entry.pauseCommand, entry.resumeCommand, entry.conversationsCommand, entry.sendCommand, entry.permissionsCommand, entry.setPermissionCommand]) {
		if (!argv) continue;
		try {
			accessSync(argv[0], constants.X_OK);
			if (!statSync(argv[0]).isFile()) throw new Error('not a file');
		} catch {
			throw new Error(`執行檔不存在或不能執行：${argv[0]}`);
		}
	}
	const shown = await runCommand(systemctl, ['--user', 'show', entry.service, '--property=LoadState'], { timeoutMs: SYSTEMD_TIMEOUT_MS });
	if (shown.failure) throw new Error(`查不到使用者服務：${shown.failure}`);
	if (shown.stdout.trim() !== 'LoadState=loaded') throw new Error(`找不到使用者服務 ${entry.service}`);
	if (Buffer.byteLength(JSON.stringify(entry, null, 2)) + 1 > MAX_REGISTRATION_BYTES) throw new Error('登記內容超過 16 KB');
	ensureStateDir(residentsDir(stateDir));
	writeJson(fileOf(stateDir, entry.id), entry, 2);
	return entry;
}

export function removeResident(stateDir: string, id: string): boolean {
	if (!/^[^/]+$/.test(id) || id.startsWith('.')) return false;
	try {
		rmSync(fileOf(stateDir, id));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

export type Listed = { id: string; entry: Registration; broken: null } | { id: string; entry: null; broken: string };

/** Every registration file; one that cannot be used is listed with why, and alone. */
export function listRegistrations(stateDir: string): Listed[] {
	let names: string[];
	try {
		names = readdirSync(residentsDir(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
	return names
		.filter((name) => name.endsWith('.json') && !name.startsWith('.'))
		.sort()
		.map((name): Listed => {
			const id = name.slice(0, -5);
			try {
				const file = join(residentsDir(stateDir), name);
				const info = statSync(file);
				if (!info.isFile() || info.size > MAX_REGISTRATION_BYTES) throw new Error('不是一般檔案或太大');
				if ((info.mode & 0o777) !== 0o600) throw new Error('權限要是 0600');
				let value: unknown;
				try {
					value = JSON.parse(readFileSync(file, 'utf8'));
				} catch {
					throw new Error('讀不出 JSON');
				}
				const entry = parseRegistration(value);
				if (entry.id !== id) throw new Error('id 與檔名不同');
				return { id, entry, broken: null };
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return { id, entry: null, broken: code ? `讀不到檔案（${code}）` : (error as Error).message };
			}
		});
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A status (format version 1) with only its known fields, each cut to size; throws when it does
 *  not follow the format. Anything else the command printed is dropped here. */
export function parseStatus(text: string): ResidentStatus {
	const bad = (): never => {
		throw new Error('回報的格式不符');
	};
	const data = record(JSON.parse(text)) ?? bad();
	if (data.version !== 1) throw new Error('回報的版本不是 1');
	const time = (value: unknown): string | null => {
		if (value === undefined || value === null) return null;
		const at = typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)$/.test(value) ? Date.parse(value) : NaN;
		return Number.isNaN(at) ? bad() : new Date(at).toISOString();
	};
	const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : bad());
	const short = (value: unknown): string => (typeof value === 'string' && value ? value.slice(0, 40) : bad());
	const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : bad());
	const activity = data.activity;
	if (activity !== 'idle' && activity !== 'working' && activity !== 'blocked') return bad();
	const reason = activity === 'blocked' ? (data.reason === 'quota' || data.reason === 'login' ? data.reason : bad()) : null;
	const needs = record(data.needsYou) ?? bad();
	return {
		activity,
		since: time(data.since),
		reason,
		retryAt: activity === 'blocked' ? (time(data.retryAt) ?? bad()) : null,
		paused: typeof data.paused === 'boolean' ? data.paused : bad(),
		waiting: data.waiting === null ? null : count(data.waiting),
		needsYou: { drafts: list(needs.drafts).map(count), gaveUp: count(needs.gaveUp) },
		// Every one is judged (the size limit bounds them): a ninth that is down is down.
		connections: list(data.connections).map((value) => {
			const connection = record(value) ?? bad();
			return { name: short(connection.name), ok: typeof connection.ok === 'boolean' ? connection.ok : bad(), since: time(connection.since) };
		}),
		model: data.model === undefined || data.model === null ? null : short(data.model),
		lastDoneAt: time(data.lastDoneAt),
		recent: list(data.recent)
			.slice(0, 20)
			.map((value) => {
				const item = record(value) ?? bad();
				const failure = item.failure ?? null;
				return {
					at: time(item.at) ?? bad(),
					result: typeof item.result === 'string' && Object.hasOwn(RESIDENT_RESULTS, item.result) ? (item.result as keyof typeof RESIDENT_RESULTS) : bad(),
					draft: item.draft === undefined || item.draft === null ? null : count(item.draft),
					ms: item.ms === undefined || item.ms === null ? null : count(item.ms),
					// A fixed category, never a sentence: anything that could carry content is dropped.
					failure: typeof failure === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(failure) ? failure : null
				};
			})
	};
}

export class ResidentError extends Error {
	readonly status: 404 | 409 | 502;
	constructor(status: 404 | 409 | 502, message: string) {
		super(message);
		this.status = status;
	}
}

interface Checked {
	/** The registration these readings are of: a changed one starts over. */
	signature: string;
	serviceActive: boolean;
	status: ResidentStatus | null;
	statusAt: string | null;
	readError: string | null;
	checkedAt: string;
	checkedMs: number;
}

/** One line of the record of what was done to resident agents, and by whom. */
export function noteResidentAction(stateDir: string, entry: { time: string; resident: string; action: string; ok: boolean; reason: string | null; source: string }) {
	log('INFO', 'board.residents', 'resident_action', entry);
	try {
		ensureStateDir(stateDir);
		appendFileSync(actionsFile(stateDir), JSON.stringify(entry) + '\n', { mode: 0o600 });
	} catch (error) {
		log('ERROR', 'board.residents', 'action_unsaved', exceptionFields(error));
	}
}

export interface Residents {
	/** What is known now; no check is made. */
	snapshot(): ResidentsSnapshot;
	/** Checks every agent whose data is missing or older than the interval, then what is known. */
	read(): Promise<ResidentsSnapshot>;
	/** Runs one action and answers once a check made after it has ended. */
	act(id: string, action: ResidentAction, source: string): Promise<ResidentsSnapshot>;
	close(): void;
}

export function createResidents(options: {
	stateDir: string;
	systemctl: string[];
	intervalMs: number;
	now: () => number;
	/** Whether a page is open: without one no check is made on the clock. */
	watched: () => boolean;
	publish: (snapshot: ResidentsSnapshot) => void;
}): Residents {
	const { stateDir, systemctl, intervalMs, now } = options;
	const checked = new Map<string, Checked>();
	const running = new Map<string, Promise<void>>();
	const busy = new Map<string, ResidentAction>();
	let revision = now();

	function registrations(): Listed[] {
		try {
			return listRegistrations(stateDir);
		} catch (error) {
			log('ERROR', 'board.residents', 'registrations_unreadable', exceptionFields(error));
			return [];
		}
	}

	function snapshot(): ResidentsSnapshot {
		const residents = registrations().map(({ id, entry, broken }): ResidentView => {
			const known = entry && checked.get(id);
			const data = known && known.signature === JSON.stringify(entry) ? known : null;
			return {
				id,
				name: entry?.name ?? id,
				broken,
				serviceActive: data?.serviceActive ?? null,
				readError: data?.readError ?? null,
				status: data?.status ?? null,
				statusAt: data?.statusAt ?? null,
				checkedAt: data?.checkedAt ?? null,
				busy: busy.get(id) ?? null,
				chats: !!entry?.conversationsCommand,
				sends: !!entry?.sendCommand,
				permissions: !!entry?.permissionsCommand && !!entry.setPermissionCommand
			};
		});
		return { revision: ++revision, residents };
	}
	const publish = () => options.publish(snapshot());

	async function serviceActive(service: string): Promise<boolean> {
		const shown = await runCommand(systemctl, ['--user', 'show', service, '--property=ActiveState'], { timeoutMs: SYSTEMD_TIMEOUT_MS });
		return !shown.failure && ['ActiveState=active', 'ActiveState=reloading'].includes(shown.stdout.trim());
	}

	async function readStatus(entry: Registration): Promise<{ status: ResidentStatus } | { error: string }> {
		const [program, ...args] = entry.statusCommand;
		const run = await runCommand([program], args, { timeoutMs: STATUS_TIMEOUT_MS, maxBuffer: MAX_STATUS_BYTES, killGroup: true });
		// The command's own words are not repeated: they may hold what the board must not show.
		if (run.ended === 'timeout') return { error: '狀態指令超過 5 秒沒回應' };
		if (run.ended === 'too-large') return { error: '回報超過 64 KB' };
		if (run.failure) return { error: '狀態指令執行失敗' };
		try {
			return { status: parseStatus(run.stdout) };
		} catch (error) {
			return { error: error instanceof SyntaxError ? '回報的格式不符' : (error as Error).message };
		}
	}

	/** One check of one agent; a call during one gets that one. */
	function check(entry: Registration): Promise<void> {
		let current = running.get(entry.id);
		if (current) return current;
		current = (async () => {
			const signature = JSON.stringify(entry);
			const [active, read] = await Promise.all([serviceActive(entry.service), readStatus(entry)]);
			const known = checked.get(entry.id);
			const last = known?.signature === signature ? known : null;
			const time = now();
			const at = new Date(time).toISOString();
			checked.set(entry.id, {
				signature,
				serviceActive: active,
				status: 'status' in read ? read.status : (last?.status ?? null),
				statusAt: 'status' in read ? at : (last?.statusAt ?? null),
				readError: 'error' in read ? read.error : null,
				checkedAt: at,
				checkedMs: time
			});
		})()
			.catch((error) => log('ERROR', 'board.residents', 'check_failed', { resident: entry.id, ...exceptionFields(error) }))
			.finally(() => {
				running.delete(entry.id);
				publish();
			});
		running.set(entry.id, current);
		return current;
	}

	async function read(): Promise<ResidentsSnapshot> {
		await Promise.all(
			registrations().map(({ entry }) => {
				if (!entry) return;
				const known = checked.get(entry.id);
				const fresh = known && known.signature === JSON.stringify(entry) && now() - known.checkedMs <= intervalMs;
				return fresh ? undefined : check(entry);
			})
		);
		return snapshot();
	}

	const timer = setInterval(() => {
		if (!options.watched()) return;
		const listed = registrations();
		for (const { entry } of listed) if (entry) void check(entry);
		// Added, removed or broken since: the pages hear of it though no check ran for it.
		if (!listed.some(({ entry }) => entry)) publish();
	}, intervalMs);

	return {
		snapshot,
		read,
		async act(id, action, source) {
			const entry = registrations().find((listed) => listed.id === id)?.entry;
			if (!entry) throw new ResidentError(404, '沒有這個常駐 Agent。');
			if (busy.has(id)) throw new ResidentError(409, '上一個操作還沒做完。');
			busy.set(id, action);
			let reason: string | null = null;
			let name = action === 'pause' ? '暫停' : action === 'resume' ? '恢復' : '重新啟動';
			try {
				publish();
				if (action === 'restart') {
					if (!(await serviceActive(entry.service))) name = '啟動';
					// The registration may have been removed or changed during that look: check, then act at once.
					const current = registrations().find((listed) => listed.id === id)?.entry;
					if (JSON.stringify(current) !== JSON.stringify(entry)) throw new ResidentError(409, '登記剛剛改了，沒有重新啟動。');
					const run = await runCommand(systemctl, ['--user', 'restart', entry.service], { timeoutMs: ACTION_TIMEOUT_MS });
					if (run.failure) reason = run.ended === 'timeout' ? '超過 10 秒沒回應' : 'systemd 回報失敗';
				} else {
					const [program, ...args] = action === 'pause' ? entry.pauseCommand : entry.resumeCommand;
					const run = await runCommand([program], args, { timeoutMs: ACTION_TIMEOUT_MS, maxBuffer: MAX_STATUS_BYTES, killGroup: true });
					if (run.failure) reason = run.ended === 'timeout' ? '指令超過 10 秒沒回應' : '指令執行失敗';
				}
				// A check begun before the action does not count: wait it out, then check again.
				await running.get(id);
				await check(entry);
				const after = checked.get(id);
				if (action === 'restart') {
					if (!reason && !after?.serviceActive) reason = '服務沒有跑起來';
				} else {
					const wanted = action === 'pause';
					// A command that failed stays a failure, whatever the check reads.
					const done = after && !after.readError && after.status?.paused === wanted;
					if (!done) reason ??= after?.readError ?? `重新檢查後仍${wanted ? '沒有暫停' : '是暫停'}`;
				}
			} finally {
				busy.delete(id);
				publish();
			}
			noteResidentAction(stateDir, { time: new Date(now()).toISOString(), resident: id, action: name, ok: !reason, reason, source });
			if (reason) throw new ResidentError(502, `${name}失敗：${reason}`);
			return snapshot();
		},
		close: () => clearInterval(timer)
	};
}
