import { expect, test } from 'bun:test';
import { AGENT_SWITCH_UNFINISHED_TEXT, SWITCHING_TEXT } from '../../src/lib/board/models.ts';
import { TEST_DEVICE_NOT_OWNED } from '../../src/lib/board/test-device.ts';
import type { Agent } from '../../src/lib/board/types.ts';

// Bun loads these Svelte singletons without compiling their state declarations.
const hadState = Reflect.has(globalThis, '$state');
if (!hadState) Object.defineProperty(globalThis, '$state', { configurable: true, value: <T>(value: T) => value });
const { agentClosing, AGENT_NOT_IN_HERDR_CLOSE_REASON } = await import('../../src/lib/board/agent-close.svelte.ts');
const { testDevice } = await import('../../src/lib/board/test-device.svelte.ts');
if (!hadState) Reflect.deleteProperty(globalThis, '$state');

const paused: Agent = {
	id: 'paused-agy', name: 'paused-agy', hcomName: 'paused-agy', client: 'agy', hcom: 'paused',
	noHooks: false, folder: '/project', status: 'unknown', statusSource: 'herdr', controller: false,
	herdr: { workspace: 'wA', workspaceLabel: 'Project', workspaceNumber: null, tab: '', tabPlace: null, pane: 'wA:p1' },
	inHerdr: false, pausedUnconfirmed: true, switch: null, asking: false
};

test('an agy listed only by its pause record offers close', () => {
	expect(agentClosing.blocked(paused)).toBeNull();
});

test('the close exception still requires an agy pause fallback', () => {
	for (const agent of [
		{ ...paused, hcom: 'none' as const },
		{ ...paused, pausedUnconfirmed: undefined },
		{ ...paused, client: 'claude' }
	]) expect(agentClosing.blocked(agent)).toBe(AGENT_NOT_IN_HERDR_CLOSE_REASON);
});

test('a paused fallback stays blocked during a switch or restart', () => {
	expect(agentClosing.blocked({ ...paused, restartActivity: 'switch' })).toBe(SWITCHING_TEXT);
	const switching: Agent['switch'] = {
		id: 'switch', time: '2026-12-31T00:00:00Z', state: 'agy-disconnected', error: null, from: null, to: { model: null, effort: 'medium' }
	};
	expect(agentClosing.blocked({ ...paused, switch: switching })).toBe(AGENT_SWITCH_UNFINISHED_TEXT);
});

test('a test device cannot close a paused fallback it does not own', () => {
	testDevice.set({ label: 'test', expiresAt: new Date(Date.now() + 60_000).toISOString(), owned: [] });
	try {
		expect(agentClosing.blocked(paused)).toBe(TEST_DEVICE_NOT_OWNED);
	} finally {
		testDevice.set(null);
	}
});
