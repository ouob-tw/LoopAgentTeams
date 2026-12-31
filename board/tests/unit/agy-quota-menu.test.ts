import { expect, test } from 'bun:test';
import { agyFooterModel, agyInputText, agyQuotaMenu } from '../../src/lib/board/permissions.ts';

import { quotaScreen } from '../fixtures/agy-quota-screen.ts';

test('recognizes the captured agy quota dialog but not a dialog quoted above a composer', () => {
	expect(agyQuotaMenu(quotaScreen)).toBe(true);
	const rule = '─'.repeat(60);
	expect(agyQuotaMenu(quotaScreen + `\n${rule}\n> \n${rule}\nGemini Neon H · ~/work · 5h 57%`)).toBe(false);
});

test('recognizes a wrapped legend and reset note in a narrow pane', () => {
	expect(agyQuotaMenu(quotaScreen
		.replace('tomorrow at 8:20 PM', 'tomorrow at\n  8:20 PM')
		.replace('  esc Close', '\n  esc Close')
		.replace(' · Ctx 34W · 5h 57%', ' · Ct'))).toBe(true);
});

test('retains detection when Herdr crops the title bar and wraps the footer', () => {
	const cropped = quotaScreen.slice(quotaScreen.indexOf('Quota limit reached  ('));
	expect(agyQuotaMenu(cropped.replace('H · ~/work(bypass)', 'H ·\n~/work(bypass)'))).toBe(true);
});

test('accepts every terminal-width cut after the folder in the dialog and the empty composer', () => {
	const folder = 'Gemini Neon H · ~/work(bypass)';
	const full = folder + ' · Ctx 34.1W · 5h 57% · 7d 96%';
	const rule = '─'.repeat(60);
	for (let columns = folder.length; columns <= full.length; columns++) {
		const footer = full.slice(0, columns);
		const menu = quotaScreen.replace(/Gemini Neon H.*$/, footer);
		const prompt = [menu, rule, '>', rule, footer].join('\n');
		expect(agyQuotaMenu(menu)).toBe(true);
		expect(agyFooterModel(menu)).toBe('Gemini Neon H');
		expect(agyQuotaMenu(prompt)).toBe(false);
		expect(agyFooterModel(prompt)).toBe('Gemini Neon H');
		expect(agyInputText(prompt)).toBe('');
	}
});
