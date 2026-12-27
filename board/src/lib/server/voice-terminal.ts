// Whether something asked for by voice may be typed or pressed into a client's terminal now (#1121).
// An agy stopped at a permission dialog there would take any key as the answer, which is the user's
// alone to give, and neither hcom nor Herdr says for sure that it is stopped. So its own screen is
// read right before the input, by the commands that type (`agentCommand` and `sendPaneInput` in
// herdr.ts, `tryInject` in send.ts), and nothing goes in unless it shows its input box.
// Whatever cannot be told counts as a dialog. A request that did not come by voice is not looked at.
import { agyInputText } from '../board/permissions.ts';
import { actingVia } from './acting.ts';
import type { BoardConfig } from './config.ts';
import { listAgents } from './hcom.ts';
import { listHerdrAgents, readScreen } from './herdr.ts';

export const TERMINAL_WAIT_TEXT = '等你到終端機確認，沒有送出';

async function agyRefusal(config: BoardConfig, pane: string): Promise<string | null> {
	const screen = await readScreen(config, pane, 'detection');
	return 'text' in screen && agyInputText(screen.text) !== null ? null : TERMINAL_WAIT_TEXT;
}

/** Why nothing may be typed into this pane by voice; null when it may, or voice did not ask. */
export async function spokenPaneRefusal(config: BoardConfig, pane: string): Promise<string | null> {
	if (actingVia() !== 'voice') return null;
	const list = await listHerdrAgents(config);
	const there = list.ok ? list.agents.filter((agent) => agent.pane === pane) : [];
	return there.length === 1 && there[0].client !== 'agy' ? null : agyRefusal(config, pane);
}

/** The same for the client hcom has under this name. */
export async function spokenInjectRefusal(config: BoardConfig, hcomName: string): Promise<string | null> {
	if (actingVia() !== 'voice') return null;
	const list = await listAgents(config);
	const there = list.ok ? list.agents.filter((agent) => agent.name === hcomName) : [];
	if (there.length === 1 && there[0].client !== 'agy') return null;
	return there.length === 1 && there[0].pane ? agyRefusal(config, there[0].pane) : TERMINAL_WAIT_TEXT;
}
