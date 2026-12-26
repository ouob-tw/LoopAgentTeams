// Skill-name hints in the command line and the new form: the rules the page and the server share.
// Typing `/` for a Claude recipient, or `/` or `$` for a Codex one, at the start of the box, a line or after
// a space lists the skills it can use; picking one puts it in as that client writes it. agy takes a
// name as a command only where its message begins (`leadingNames`), so only there are its listed.

/** One skill a client can use: the name it is called by, and the first sentence of its description. */
export interface Skill {
	name: string;
	summary: string;
}

/** The skills of one client in one folder, as `/api/skills` answers. */
export interface SkillList {
	skills: Skill[];
}

/** The character that calls a skill in this client; null for a client that gets no hints. */
export function skillTrigger(client: string): '/' | '$' | null {
	return client === 'claude' || client === 'agy' ? '/' : client === 'codex' ? '$' : null;
}

/** The `/name`s before the one typed at `start`, when nothing else is before it: agy 1.6.4 takes a
 *  name as a command only at the start of the message or after names that are commands themselves;
 *  null when other text comes first. `addressed`: a leading `@name` of the command line says who the
 *  message is for and is not part of it. */
export function leadingNames(text: string, start: number, addressed: boolean): string[] | null {
	const typed = text.slice(0, start);
	const before = addressed ? typed.replace(/^\s*@\S*/, '') : typed;
	if (!/^\s*(?:\/[\p{L}\p{N}_.:-]+\s+)*$/u.test(before)) return null;
	return before.split(/\s+/).filter(Boolean).map((name) => name.slice(1));
}

/** A character a skill's name may hold: a plugin's skill has its plugin's name and a colon first. */
const NAME = /^[\p{L}\p{N}_.:-]*$/u;

/** The skill name being typed before the cursor (Codex accepts `/` for its `$` form too): where its trigger is and what follows it; null
 *  when the cursor is not in one, as inside a word or a path (`a/b`, `/home/u`). */
export function skillQuery(text: string, caret: number, trigger: string): { start: number; query: string } | null {
	let start = caret;
	while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
	if (text[start] !== trigger && !(trigger === '$' && text[start] === '/')) return null;
	const query = text.slice(start + 1, caret);
	return NAME.test(query) ? { start, query } : null;
}

/** The skills whose name holds what is typed, ignoring case: those starting with it first, each
 *  part by name. */
export function matchSkills(skills: Skill[], query: string): Skill[] {
	const typed = query.toLowerCase();
	const byName = (a: Skill, b: Skill) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0);
	const starting = skills.filter((skill) => skill.name.toLowerCase().startsWith(typed)).sort(byName);
	const holding = skills.filter((skill) => !skill.name.toLowerCase().startsWith(typed) && skill.name.toLowerCase().includes(typed)).sort(byName);
	return [...starting, ...holding];
}

/** The text with the name typed from `start` (its trigger) up to the cursor replaced by the trigger
 *  and the skill's name, with a space after it unless whitespace follows already (a space
 *  also ends the text when nothing follows); what follows the cursor stays as it is. Where the cursor goes. */
export function insertSkill(text: string, start: number, caret: number, trigger: string, name: string): { value: string; caret: number } {
	const rest = text.slice(caret);
	const written = `${trigger}${name}${rest && /^\s/.test(rest) ? '' : ' '}`;
	const value = text.slice(0, start) + written + rest;
	return { value, caret: start + trigger.length + name.length + (written.endsWith(' ') ? 1 : 0) };
}

/** The first sentence of a description: up to its first full stop, a sentence going on over
 *  several lines read as one line; the whole of it without a full stop. */
export function firstSentence(description: string): string {
	const text = description.trim().replace(/\s+/g, ' ');
	const end = /[.!?](?=\s|$)|[。！？]/u.exec(text);
	return end ? text.slice(0, end.index + 1) : text;
}
