// What the settings form sends: only the keys it changes, with null deleting a key.
import { expect, test } from 'bun:test';
import { changesFrom, formFrom, outcomeOf, lockEnd, lockLook, resetEnd, revertedForm, standingOf, valueOf, type PreauthLayer, type SiteLock, type SiteLocks } from '../../src/lib/board/preauth.ts';

const layer: PreauthLayer = {
	path: '/x',
	exists: true,
	sha256: 'a',
	problems: [],
	actions: { push: { allow: true, branches: ['dev'] }, merge: { allow: false } },
	advisor: { may_settle: ['a'] }
};

test('an untouched form changes nothing', () => {
	expect(changesFrom(layer, formFrom(layer), 'global')).toEqual({});
});

test('each edit names only its own key', () => {
	const form = formFrom(layer);
	form.actions.merge.allow = 'allow';
	form.actions.push.allow = 'inherit';
	form.actions.push.branches.push('rel');
	form.must_ask.push('花錢');
	expect(changesFrom(layer, form, 'global')).toEqual({
		actions: { merge: { allow: true }, push: { allow: null, branches: ['dev', 'rel'] } },
		advisor: { must_ask: ['花錢'] }
	});
});

test('a blank row is not saved, and removing the last row deletes the key', () => {
	const form = formFrom(layer);
	form.may_settle.push('  ');
	expect(changesFrom(layer, form, 'global')).toEqual({});
	form.may_settle = ['  '];
	form.actions.push.branches = [];
	expect(changesFrom(layer, form, 'global')).toEqual({ actions: { push: { branches: null } }, advisor: { may_settle: null } });
});

test('hand-written spaces in a list are not an edit', () => {
	const handWritten: PreauthLayer = { ...layer, actions: { push: { branches: [' dev'] } }, advisor: { may_settle: ['a\n'] } };
	expect(changesFrom(handWritten, formFrom(handWritten), 'global')).toEqual({});
});

test('a project form leaves the test environment alone, and [advisor] is only the global form\'s', () => {
	const project: PreauthLayer = { ...layer, actions: { 'deploy-test': { allow: true, target: 'stage' } }, advisor: { may_settle: [' hand written '] } };
	const form = formFrom(project);
	expect(changesFrom(project, form, 'project')).toEqual({});
	form.actions['deploy-test'].allow = 'inherit';
	form.may_settle.push('不會送出');
	expect(changesFrom(project, form, 'project')).toEqual({ actions: { 'deploy-test': { allow: null } } });
	expect(changesFrom(project, form, 'global').actions?.['deploy-test']).toEqual({ allow: null });
});

const project = (value: unknown) => ({ value, layer: 'project', source: null }) as const;
const global = (value: unknown) => ({ value, layer: 'global', source: null }) as const;

test('the result says what ends up happening, and where the allow comes from', () => {
	const goes = { asks: false, text: '不問直接做' };
	const asks = { asks: true, text: '會問你' };
	expect(outcomeOf('push', { allow: project(true), branches: global(['dev']) })).toEqual({ ...goes, note: '來自專案', fromGlobal: false });
	expect(outcomeOf('deploy-prod', { allow: global(true) })).toEqual({ ...goes, note: '來自全域', fromGlobal: true });
	expect(outcomeOf('push', { allow: project(false), branches: global(['dev']) })).toEqual({ ...asks, note: '來自專案', fromGlobal: false });
	expect(outcomeOf('merge', { allow: global(false) })).toEqual({ ...asks, note: '來自全域', fromGlobal: true });
	expect(outcomeOf('deploy-prod')).toEqual({ ...asks, note: '沒有設定', fromGlobal: false });
});

test('allowed without what the tool also needs still asks, and says what is missing', () => {
	expect(outcomeOf('merge', { allow: global(true) })).toMatchObject({ asks: true, note: '缺分支清單', fromGlobal: true });
	expect(outcomeOf('merge', { allow: project(true), branches: project([]) })).toMatchObject({ asks: true, note: '缺分支清單', fromGlobal: false });
	expect(outcomeOf('deploy-test', { allow: global(true) })).toMatchObject({ asks: true, note: '缺測試環境' });
	expect(outcomeOf('deploy-test', { allow: global(true), target: project('staging') })).toMatchObject({ asks: false });
	// `check` wants only that a target is written.
	expect(outcomeOf('deploy-test', { allow: global(true), target: project('') })).toMatchObject({ asks: false });
});

test('allowed with a time window says it asks outside it', () => {
	expect(outcomeOf('deploy-prod', { allow: project(true), hours: global('09:00-18:00'), timezone: global('Asia/Taipei') })).toMatchObject({ asks: false, note: '來自專案，時段外會問你' });
});

test('a refused save puts back what it sent and keeps what was edited after', () => {
	const saved = formFrom(layer);
	const sent = structuredClone(saved);
	sent.actions.push.allow = 'ask';
	sent.may_settle = ['a', '送出的'];
	const now = structuredClone(sent);
	now.must_ask = ['之後打的'];
	const form = revertedForm(saved, sent, now);
	expect(form.actions.push.allow).toBe('allow');
	expect(form.may_settle).toEqual(['a']);
	expect(form.must_ask).toEqual(['之後打的']);

	// Two rows of one list: the refused row goes back, the row typed after stays.
	const rows = structuredClone(saved);
	rows.may_settle = ['a', ''];
	const sentRows = structuredClone(rows);
	sentRows.may_settle = ['被拒的', ''];
	const nowRows = structuredClone(sentRows);
	nowRows.may_settle = ['被拒的', '之後打的'];
	expect(revertedForm(rows, sentRows, nowRows).may_settle).toEqual(['a', '之後打的']);

	// A refused deletion brings the row back, also the last one.
	const three = structuredClone(saved);
	three.may_settle = ['a', 'b', 'c'];
	const sentTwo = structuredClone(three);
	sentTwo.may_settle = ['a', 'c'];
	expect(revertedForm(three, sentTwo, structuredClone(sentTwo)).may_settle).toEqual(['a', 'b', 'c']);
	const none = structuredClone(saved);
	none.may_settle = [];
	expect(revertedForm(saved, none, structuredClone(none)).may_settle).toEqual(['a']);
});

test('a file with errors makes every result ask, whatever the values say', () => {
	expect(outcomeOf('deploy-prod', { allow: global(true) }, true)).toEqual({ asks: true, text: '會問你', note: '設定檔有錯', fromGlobal: false });
});

test('a value under an action names its own layer', () => {
	expect(valueOf(global(['dev', 'rel']))).toEqual({ text: 'dev、rel', note: '來自全域', fromGlobal: true });
	expect(valueOf(project('staging'))).toEqual({ text: 'staging', note: '來自專案', fromGlobal: false });
	expect(valueOf(undefined)).toEqual({ text: '', note: '未設定', fromGlobal: false });
	expect(valueOf(project([]))).toEqual({ text: '（空）', note: '來自專案', fromGlobal: false });
});

test('spending limits send the changed amount; emptying deletes, and text that is no amount is sent for the helper to refuse', () => {
	const limited: PreauthLayer = { ...layer, spend: { per_case_usd: 5, per_month_usd: 20 } };
	const form = formFrom(limited);
	expect(form.spend).toEqual({ per_case_usd: '5', per_month_usd: '20' });
	form.spend.per_case_usd = '7.5';
	form.spend.per_month_usd = '';
	expect(changesFrom(limited, form, 'global')).toEqual({ spend: { per_case_usd: 7.5, per_month_usd: null } });
	form.spend.per_month_usd = 'abc';
	expect(changesFrom(limited, form, 'project').spend?.per_month_usd).toBe('abc');
});

test('a standing yes shows while it counts, and only its own place is sent when closed (#1071)', () => {
	const entry = { kinds: ['unset'], source: 'D12', at: '2026-12-24T00:00:00+00:00' };
	const main = { ...entry, branch: 'main' };
	const dev = { ...entry, branch: 'dev', closed_at: '2026-12-24T01:00:00+00:00' };
	expect(standingOf('merge', { always: project([main, dev]) }).map(({ place, inEffect }) => [place, inEffect])).toEqual([['main', true]]);
	// Only past what its card showed: a setting to ask by layer, and a branch the list does not name.
	const counts = (change: object, values: object) => standingOf('merge', { always: project([{ ...main, ...change }]), ...values })[0].inEffect;
	expect(counts({}, { allow: global(false) })).toBe(false);
	expect(counts({ kinds: ['allow-false'], over: ['global'] }, { allow: global(false), branches: project(['main']) })).toBe(true);
	expect(counts({ kinds: ['allow-false'], over: ['global'] }, { allow: project(false), branches: project(['main']) })).toBe(false);
	expect(counts({ kinds: ['missing-record'] }, { allow: project(true), branches: project(['dev']) })).toBe(false);
	expect(counts({ kinds: ['branch-list'] }, { allow: project(true), branches: project(['dev']) })).toBe(true);
	// A branch's yes does not make the whole action pass; a deploy's does, for the target set today.
	expect(outcomeOf('merge', { always: project([main]) }).asks).toBe(true);
	const stage = project([{ ...entry, target: 'stage' }]);
	expect(outcomeOf('deploy-test', { always: stage, target: project('stage') })).toEqual({ asks: false, text: '不問直接做', note: '自動同意', fromGlobal: false });
	expect(outcomeOf('deploy-test', { always: stage, target: project('other') }).asks).toBe(true);

	const file: PreauthLayer = { ...layer, actions: { merge: { always: [main, dev] } }, advisor: {} };
	const form = formFrom(file);
	form.actions.merge.close.push('main');
	expect(changesFrom(file, form, 'project')).toEqual({ actions: { merge: { close: ['main'] } } });
	expect(changesFrom(file, form, 'global')).toEqual({});
});

test('a site lock reads as what it is, and is ended by naming what was read of it', () => {
	const held: SiteLock = { shared: true, status: 'locked', branch: 'preview', commit: 'abcdef0123', revision: 7, locked_at: '', locked_by: 'luna', last_error: null, corrupt: false, error: null };
	const free: SiteLock = { ...held, status: null, branch: null, commit: null, revision: null };
	const damaged: SiteLock = { ...free, corrupt: true, error: 'why' };
	const file = (lock: SiteLock, more: Partial<SiteLocks> = {}): SiteLocks => ({ file_sha256: 'f', file_corrupt: false, file_error: null, sites: { shared: lock, alone: { ...held, shared: false } }, ...more });
	const seen = (lock: SiteLock, more?: Partial<SiteLocks>) => [lockLook(lock, file(lock, more))?.state, lockEnd('shared', lock, file(lock, more))?.change];
	const unlock = { unlock_site: { site: 'shared', expected_revision: 7 } };
	expect(seen(held)).toEqual(['locked', unlock]);
	expect(seen({ ...held, status: 'deploying' })).toEqual(['deploying', unlock]);
	expect(seen({ ...held, status: 'deploying', last_error: 'exit 1' })).toEqual(['failed', unlock]);
	expect(seen(damaged)).toEqual(['entry', { repair_site_lock: { site: 'shared', expected_file_sha256: 'f' } }]);
	expect(seen(free)).toEqual([undefined, undefined]);
	// Damaged as a whole, only the whole file can be reset; unreadable, not even that.
	expect(seen(free, { file_corrupt: true })).toEqual(['file', undefined]);
	const reset = resetEnd(file(free, { file_corrupt: true }));
	expect(reset?.change).toEqual({ reset_corrupt_locks: { confirm: true, expected_file_sha256: 'f' } });
	expect(reset?.what[0]).toBe('受影響的共用站點：shared');
	expect(resetEnd(file(free, { file_corrupt: true, file_sha256: null }))).toBeNull();
	expect(resetEnd(file(held))).toBeNull();
});
