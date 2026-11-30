// 直打's unsent text put into the command line by the user's press. The line must go to the agent
// it was typed for, so what decides is whom the whole line would go to, as it is when it is sent.
import { parseCommand } from './messages.ts';
import type { Controller } from './types.ts';

type Named = Pick<Controller, 'id' | 'hcomName' | 'status'>;

/** Whose text it is: a controller, or without one the agent whose page is open. */
export interface LineOwner {
	controller?: Named;
	controllers: Named[];
}

/** The draft with `text` at its end, on a line of its own, and the name that had to go first, as the
 *  controllers share a draft; or why it cannot be added. */
export function unsentLine(draft: string, text: string, { controller, controllers }: LineOwner): { line: string; names: string | null } | { reason: string } {
	const line = draft.trim() ? `${draft}\n${text}` : text;
	const draftNamed = draft.trimStart().startsWith('@');
	const elsewhere = { reason: draftNamed ? '要先改掉輸入列開頭的 @' : '這段字開頭是 @，加了會傳給別人' };
	// A line that names someone never goes to the agent whose page is open.
	if (!controller) return line.trimStart().startsWith('@') ? elsewhere : { line, names: null };
	const names = draftNamed ? null : `@${controller.hcomName}`;
	const whole = names ? `${names} ${line}` : line;
	const arrives = (said: string) => {
		const parsed = parseCommand(said, controllers, undefined, true);
		return parsed.ok && parsed.controller.id === controller.id;
	};
	if (arrives(whole)) return { line: whole, names };
	// With a word in it, it would.
	if (!text.trim() && arrives(`${whole}x`)) return { reason: '只有空白，不能加' };
	return draftNamed ? elsewhere : { reason: `${names} 現在是別人的名稱，不能加` };
}
