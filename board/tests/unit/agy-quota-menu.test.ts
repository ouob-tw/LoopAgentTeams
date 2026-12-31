import { expect, test } from 'bun:test';
import { agyQuotaMenu } from '../../src/lib/board/permissions.ts';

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
