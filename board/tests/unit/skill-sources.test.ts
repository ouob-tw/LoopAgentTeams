// Where the skill hints come from: Claude's skill folders and enabled plugins read from temporary
// home and project folders, never the real ones; a SKILL.md's description as its front matter has it.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { agySkills, claudeSkills, skillDescription } from '../../src/lib/server/skills.ts';
import { loadConfig } from '../../src/lib/server/config.ts';

const base = mkdtempSync(join(tmpdir(), 'lat-board-skills-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function write(path: string, content: string | object) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}
const skill = (description: string, name = 'ignored') => `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`;
const names = (list: { name: string }[]) => list.map((entry) => entry.name).sort();

describe('a description', () => {
	test('a plain value, quoted or not', () => {
		expect(skillDescription(skill('Does a thing. More.'))).toBe('Does a thing. More.');
		expect(skillDescription('---\nname: a\ndescription: "Quoted: yes."\n---\n')).toBe('Quoted: yes.');
		expect(skillDescription("---\ndescription: 'It''s fine.'\n---\n")).toBe("It's fine.");
	});
	test('a block or a value going on over indented lines', () => {
		expect(skillDescription('---\ndescription: >\n  Folded line\n  goes on.\nname: x\n---\n')).toBe('Folded line goes on.');
		expect(skillDescription('---\ndescription: |\n  First line.\n  Second line.\n---\n')).toBe('First line.\nSecond line.');
		expect(skillDescription('---\ndescription: Starts here\n  and ends here.\nname: x\n---\n')).toBe('Starts here and ends here.');
	});
	test('none without front matter or the field', () => {
		expect(skillDescription('# Just a heading\n')).toBe('');
		expect(skillDescription('---\nname: x\n---\n')).toBe('');
	});
});

describe("Claude's skills", () => {
	const home = join(base, 'home');
	const repo = join(base, 'repo');
	const sub = join(repo, 'pkg', 'sub');
	const plugin = join(home, '.claude/plugins/cache/market/tool/1.0');
	write(join(home, '.claude/skills/user-one/SKILL.md'), skill('User skill. Second.'));
	// A skill installed as a link to its folder elsewhere, as `bunx skills` does.
	write(join(base, 'store/linked/SKILL.md'), skill('Linked skill.'));
	symlinkSync(join(base, 'store/linked'), join(home, '.claude/skills/linked'));
	write(join(home, '.claude/skills/no-file/README.md'), 'not a skill');
	write(join(home, '.claude/skills/.hidden/SKILL.md'), skill('Hidden.'));
	mkdirSync(join(repo, '.git'), { recursive: true });
	write(join(repo, '.claude/skills/repo-root/SKILL.md'), skill('At the root.'));
	write(join(sub, '.claude/skills/in-sub/SKILL.md'), skill('In the folder.', 'front-matter-name'));
	write(join(base, '.claude/skills/above-repo/SKILL.md'), skill('Above the repo.'));
	// Codex's places are not Claude's.
	write(join(repo, '.agents/skills/codex-only/SKILL.md'), skill('Codex.'));
	write(join(home, '.agents/skills/codex-user/SKILL.md'), skill('Codex.'));
	write(join(plugin, 'skills/design/SKILL.md'), skill('Plugin skill.'));
	write(join(home, '.claude/plugins/cache/market/off/1.0/skills/unused/SKILL.md'), skill('Off.'));
	write(join(home, '.claude/plugins/installed_plugins.json'), {
		version: 2,
		plugins: {
			'tool@market': [{ scope: 'user', installPath: plugin }],
			'off@market': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/market/off/1.0') }],
			'gone@moved': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/moved/gone/1.0') }]
		}
	});
	// A marketplace Claude ignores: the user's settings say it comes from somewhere else.
	write(join(home, '.claude/plugins/cache/moved/gone/1.0/skills/ignored/SKILL.md'), skill('Ignored.'));
	write(join(home, '.claude/plugins/known_marketplaces.json'), {
		market: { source: { source: 'github', repo: 'a/market' } },
		moved: { source: { source: 'github', repo: 'a/moved' } }
	});
	write(join(home, '.claude/settings.json'), {
		enabledPlugins: { 'tool@market': true, 'off@market': false, 'gone@moved': true },
		extraKnownMarketplaces: { market: { source: { repo: 'a/market', source: 'github' } }, moved: { source: { source: 'github', repo: 'a/moved', path: '/elsewhere' } } }
	});

	test("the user's, the folder's and those above it up to the Git root, and enabled plugins' Claude loads", () => {
		const list = claudeSkills(sub, home);
		expect(names(list)).toEqual(['in-sub', 'linked', 'repo-root', 'tool:design', 'user-one']);
		expect(list.find((entry) => entry.name === 'user-one')?.summary).toBe('User skill.');
		expect(list.find((entry) => entry.name === 'tool:design')?.summary).toBe('Plugin skill.');
	});
	test("a folder's own settings can turn a plugin off", () => {
		const own = join(base, 'own');
		mkdirSync(join(own, '.git'), { recursive: true });
		write(join(own, '.claude/settings.local.json'), { enabledPlugins: { 'tool@market': false } });
		expect(names(claudeSkills(own, home))).toEqual(['linked', 'user-one']);
	});
	test('outside a Git project, every folder above counts', () => {
		const plain = join(base, 'plain', 'deep');
		mkdirSync(plain, { recursive: true });
		expect(names(claudeSkills(plain, home))).toContain('above-repo');
	});
	test('a missing folder or home gives what there is, without failing', () => {
		expect(names(claudeSkills(join(base, 'missing'), home))).toContain('user-one');
		expect(claudeSkills(join(base, 'missing'), join(base, 'no-home')).filter((entry) => entry.name !== 'above-repo')).toEqual([]);
	});
});

describe('the default Codex commands in a background service', () => {
	const home = join(base, 'codex-home');
	const bin = join(home, '.bun/bin');
	const onPath = join(base, 'on-path');
	mkdirSync(bin, { recursive: true });
	mkdirSync(onPath, { recursive: true });
	writeFileSync(join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
	writeFileSync(join(onPath, 'codex'), '#!/bin/sh\n', { mode: 0o755 });

	test('finds the installed Bun executable when the service PATH omits it', () => {
		const config = loadConfig({ HOME: home, PATH: join(onPath, 'missing') });
		expect(config.skillsCommand).toEqual([join(bin, 'codex'), 'app-server']);
		expect(config.voiceCall.command.slice(0, 2)).toEqual([join(bin, 'codex'), 'app-server']);
	});
	test('prefers Codex on PATH even if Bun also has it', () => {
		const config = loadConfig({ HOME: home, PATH: onPath });
		expect(config.skillsCommand).toEqual(['codex', 'app-server']);
		expect(config.voiceCall.command.slice(0, 2)).toEqual(['codex', 'app-server']);
	});
	test('leaves the command name for startup to report a missing Codex', () => {
		const config = loadConfig({ HOME: join(base, 'missing-home'), PATH: join(base, 'missing-path') });
		expect(config.skillsCommand).toEqual(['codex', 'app-server']);
		expect(config.voiceCall.command.slice(0, 2)).toEqual(['codex', 'app-server']);
	});
	test('keeps explicit command overrides and the test default', () => {
		expect(loadConfig({ HOME: home, PATH: '', LAT_BOARD_SKILLS_COMMAND: '["codex","custom"]' }).skillsCommand).toEqual(['codex', 'custom']);
		expect(loadConfig({ HOME: home, PATH: '', LAT_BOARD_VOICE_CALL_COMMAND: '["custom","app-server"]' }).voiceCall.command).toEqual(['custom', 'app-server']);
		expect(loadConfig({ HOME: home, PATH: '', NODE_ENV: 'test' }).voiceCall.command).toEqual(['false']);
	});
});

describe("agy's skills, as agy 1.6.4 was seen to take them", () => {
	const home = join(base, 'agy-home');
	const repo = join(base, 'agy-repo');
	const mid = join(repo, 'mid');
	const cwd = join(mid, 'cwd');
	mkdirSync(join(repo, '.git'), { recursive: true });
	// Highest first: the Git project's root, each folder down to the one worked in, then the four
	// user folders.
	const roots = [
		join(repo, '.agents/skills'),
		join(mid, '.agents/skills'),
		join(cwd, '.agents/skills'),
		join(home, '.gemini/antigravity-cli/skills'),
		join(home, '.gemini/config/skills'),
		join(home, '.gemini/skills'),
		join(home, '.agents/skills')
	];
	roots.forEach((root, at) => {
		write(join(root, `only-${at}/SKILL.md`), skill(`Only ${at}. More.`, `only-${at}`));
		if (at + 1 < roots.length) {
			write(join(root, `pair-${at}/SKILL.md`), skill(`Winner ${at}.`, `pair-${at}`));
			write(join(roots[at + 1]!, `pair-${at}/SKILL.md`), skill(`Loser ${at}.`, `pair-${at}`));
		}
	});
	const cli = roots[3]!;
	write(join(cli, 'folder-name/SKILL.md'), skill('Named in its front matter.', 'front-name'));
	write(join(cli, 'unnamed/SKILL.md'), '---\ndescription: No name.\n---\n');
	write(join(cli, 'no-front-matter/SKILL.md'), 'Just text.\n');
	write(join(cli, '.dotted/SKILL.md'), skill('Dotted.', 'dotted'));
	write(join(cli, 'group/nested/SKILL.md'), skill('Nested.', 'nested'));
	write(join(base, 'agy-store/linked/SKILL.md'), skill('Linked.', 'linked'));
	symlinkSync(join(base, 'agy-store/linked'), join(cli, 'linked'));
	write(join(cli, 'hidden/SKILL.md'), '---\nname: hidden\ndisable-slash-command: true\n---\n');
	write(join(cli, 'self-only/SKILL.md'), '---\nname: self-only\ndescription: Typed only.\ndisable-model-invocation: true\n---\n');
	// The higher copy turns the command off: the lower one is not called in its place.
	write(join(roots[0]!, 'shade/SKILL.md'), '---\nname: shade\ndescription: Off.\ndisable-slash-command: true\n---\n');
	write(join(cli, 'shade/SKILL.md'), skill('Shaded.', 'shade'));
	// Of two in one root one is off: whether the name is called was not seen.
	write(join(cli, 'half-a/SKILL.md'), '---\nname: half\ndisable-slash-command: true\n---\n');
	write(join(cli, 'half-b/SKILL.md'), skill('On.', 'half'));
	// Two folders of one root under one name: which one agy takes was not seen.
	write(join(cli, 'twin-a/SKILL.md'), skill('First.', 'twin'));
	write(join(cli, 'twin-b/SKILL.md'), skill('Second.', 'twin'));
	write(join(base, '.agents/skills/above-repo/SKILL.md'), skill('Above.', 'above-repo'));

	const listed = () => Object.fromEntries(agySkills(cwd, home).map((entry) => [entry.name, entry.summary]));

	test('every root, a duplicated name once from the higher one', () => {
		const found = listed();
		roots.forEach((_, at) => expect(found[`only-${at}`]).toBe(`Only ${at}.`));
		for (let at = 0; at + 1 < roots.length; at++) expect(found[`pair-${at}`]).toBe(`Winner ${at}.`);
		expect(found['above-repo']).toBeUndefined();
	});
	test('called by the front matter name; only what `/name` calls', () => {
		const found = listed();
		expect(found['front-name']).toBe('Named in its front matter.');
		expect(found.unnamed).toBe('No name.');
		expect(found.dotted).toBe('Dotted.');
		expect(found.linked).toBe('Linked.');
		expect(found['self-only']).toBe('Typed only.');
		expect(found.twin).toBe('');
		for (const name of ['folder-name', 'no-front-matter', 'group', 'nested', 'hidden', 'shade', 'half']) expect(found[name]).toBeUndefined();
	});
	test("outside a Git project only the folder's own workspace skills", () => {
		const plain = join(base, 'agy-plain');
		write(join(plain, '.agents/skills/above/SKILL.md'), skill('Above.', 'above'));
		write(join(plain, 'child/.agents/skills/here/SKILL.md'), skill('Here.', 'here'));
		expect(names(agySkills(join(plain, 'child'), join(base, 'no-home')))).toEqual(['here']);
	});
	test('a skills folder that cannot be read is an error, not an empty list', () => {
		const locked = join(base, 'agy-locked', '.agents/skills');
		mkdirSync(locked, { recursive: true });
		chmodSync(locked, 0);
		try {
			expect(() => agySkills(join(base, 'agy-locked'), home)).toThrow();
		} finally {
			chmodSync(locked, 0o700);
		}
	});
});
