// 60-column hcom term capture, with the workspace path redacted.
export const quotaScreen = [
	'─'.repeat(60),
	'Antigravity CLI  quota limit reached',
	'Quota limit reached  (Google AI Pro)',
	'',
	'> Upgrade to AI Ultra',
	'  You can upgrade to a Google AI Ultra plan to receive',
	'  higher rate limits.',
	'  Add AI credits',
	'  Purchase top-up credits in your browser',
	'  Switch model',
	'  Continue with another available model (/model)',
	'  Not now',
	'  Wait until quota resets tomorrow at 8:20 PM',
	'',
	'Keyboard: ↑/↓ Navigate  enter Select  esc Close',
	'',
	'Gemini Neon H · ~/work(bypass) · Ctx 34W · 5h 57%'
].join('\n');

// Gemini usage readings supplied for the real 60-column dialog, with account data omitted.
export const observedAgyQuota = {
	limited: [
		{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.0067396667, reset_time: '2027-01-01T12:20:19Z' },
		{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.5620543, reset_time: '2026-12-31T13:01:48Z' }
	],
	refilled: [
		{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2027-01-07T16:58:49Z' },
		{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.93, reset_time: '2026-12-31T21:58:49Z' }
	]
};

// Rows retained from the 60-column post-Esc capture, with link, error ID and workspace redacted.
export const agyAfterEsc = [
	"⚠ You've reached your Google AI Pro quota limit. Resets",
	'tomorrow at 8:20 PM.',
	'You can upgrade to a Google AI Ultra plan to receive higher',
	'rate limits.',
	'Upgrade to AI Ultra:',
	'[link removed]',
	'',
	'─'.repeat(57),
	'> <hcom>',
	'⣾ Running command...',
	'─'.repeat(60),
	'>',
	'─'.repeat(60),
	'Gemini Neon H · ~/work(bypass) · Ctx 34W · 5h 57%'
].join('\n');
