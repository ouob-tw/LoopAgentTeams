// Where a folder-trust question is shown and marked (#941): the page that started its launch, and
// the roster card, workspace heading or task card that leads there; nothing once it is answered.
import { expect, test } from 'bun:test';
import { onLaunchPage, onTaskPage, onWorkspacePage, trustFrom, trustWaits, type TrustConfirmation, type TrustOrigin } from '../../src/lib/board/trust-confirm.ts';

const question = (id: string, origin: TrustOrigin): TrustConfirmation => ({ id, origin, client: 'claude', folder: '/p', extras: [], since: '2026-12-18T00:00:00.000Z' });
const waiting = [
	question('c', { kind: 'controller', launchId: 'L1' }),
	question('a', { kind: 'agent', launchId: 'L2', workspace: 'wA' }),
	question('n', { kind: 'agent', launchId: 'L3', workspace: null }),
	question('t', { kind: 'task', taskId: 'T1' }),
	question('o', { kind: 'other' })
];
const ids = (list: TrustConfirmation[]) => list.map((item) => item.id);

test('each page shows the questions its launches raised', () => {
	expect(ids(trustFrom(waiting, onLaunchPage))).toEqual(['c', 'n', 'o']);
	expect(ids(trustFrom(waiting, onWorkspacePage('wA')))).toEqual(['a']);
	expect(ids(trustFrom(waiting, onWorkspacePage('wB')))).toEqual([]);
	expect(ids(trustFrom(waiting, onTaskPage('T1')))).toEqual(['t']);
});

test('the marks follow the list: launch cards, workspaces and tasks; none once it is empty', () => {
	const marks = trustWaits(waiting);
	expect([...marks.launches]).toEqual(['L1']);
	expect([...marks.workspaces]).toEqual(['wA']);
	expect([...marks.tasks]).toEqual(['T1']);
	expect(trustWaits([])).toEqual({ launches: new Set(), workspaces: new Set(), tasks: new Set() });
});
