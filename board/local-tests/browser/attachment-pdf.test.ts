import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { withAttachments } from '../../src/lib/board/attachments.ts';
import { startChrome, Tab } from '../../tests/browser.ts';
import { NODE, startFixture, type Fixture } from '../../tests/harness.ts';

/** A one-page PDF that says PREVIEW PDF. */
function pdf(): Buffer {
	const text = 'BT /F1 24 Tf 40 60 Td (PREVIEW PDF) Tj ET';
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
		`<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
	];
	let out = '%PDF-1.4\n';
	const offsets = objects.map((object, index) => {
		const offset = out.length;
		out += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out);
}

const SENT = '#panel-sent:not([hidden])';
const injectDir = mkdtempSync(join(tmpdir(), 'lat-board-pdf-inject-'));
let fixture: Fixture;
let cookie: string;
let pdfPath: string;
let session: string;

beforeAll(async () => {
	fixture = await startFixture({
		env: { LAT_BOARD_INJECT_COMMAND: JSON.stringify([NODE, join(import.meta.dir, '../../tests/fake-inject.mjs'), injectDir]) }
	});
	cookie = await fixture.login('attachment-preview');
	const bytes = pdf();
	const started = await fixture.fetch('/api/uploads', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'report.pdf', size: bytes.length }),
		cookie
	});
	const { id, path } = await started.json();
	const put = await fixture.fetch(`/api/uploads/${id}?offset=0`, {
		method: 'PUT',
		headers: { 'content-type': 'application/octet-stream' },
		body: new Uint8Array(bytes),
		cookie
	});
	expect(put.status).toBe(200);
	pdfPath = path;

	const lead = fixture.bound('lat', 'lead', { session_id: 's-lead' });
	session = lead.session_id;
	fixture.list([lead]);
	fixture.setHcom({ agents: [{ name: 'lead', session_id: 's-lead', status: 'listening' }] });
	const sent = await fixture.fetch('/api/messages', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ controllerId: session, text: withAttachments('看附件', [pdfPath]) }),
		cookie
	});
	expect(sent.status).toBe(200);
	await fixture.refresh(cookie);
}, 60_000);

afterAll(async () => {
	await fixture?.cleanup();
	rmSync(injectDir, { recursive: true, force: true });
});

/**
 * Chrome as the user runs it, with its process sandbox on: the PDF viewer draws nothing in a Chrome
 * started with --no-sandbox, as the other browser tests start it.
 */
async function sandboxedChrome(): Promise<{ debugPort: number; tab: Tab; close: () => void }> {
	const { chrome, profile, end: close } = startChrome(['--headless=new', '--no-first-run']);
	try {
		const file = join(profile, 'DevToolsActivePort');
		const deadline = Date.now() + 10_000;
		while (!(existsSync(file) && readFileSync(file, 'utf8').includes('\n'))) {
			if (Date.now() > deadline || chrome.exitCode !== null) throw new Error('Chrome with its sandbox did not start');
			await Bun.sleep(50);
		}
		const debugPort = Number(readFileSync(file, 'utf8').split('\n')[0]);
		return { debugPort, tab: await Tab.open(debugPort), close };
	} catch (error) {
		close();
		throw error;
	}
}

test('a PDF opens in a new tab and Chrome’s viewer shows its page', async () => {
	const chrome = await sandboxedChrome();
	try {
		const tab = chrome.tab;
		const [name, value] = cookie.split('=');
		await tab.send('Network.setCookie', { name, value, url: fixture.url });
		await tab.navigate(`${fixture.url}/?controller=${session}`);
		await tab.until(`(document.querySelector('#tab-sent')?.click(), !!document.querySelector('${SENT}'))`, 'the sent log');
		const pdfEntry = `[...document.querySelectorAll('${SENT} .attached li')].find((li) => li.title === ${JSON.stringify(pdfPath)})`;
		await tab.until(`!!${pdfEntry}?.querySelector('a.file[target="_blank"]')`, 'the PDF link');
		// A click of the user's: a page's own click() opens no tab.
		await tab.eval(`${pdfEntry}.querySelector('a.file').id = 'pdf-link'`);
		await tab.eval(`document.querySelector('#pdf-link').scrollIntoView({ block: 'center' })`);
		await tab.pointerClick('#pdf-link');
		const url = `${fixture.url}/api/uploads/file?path=${encodeURIComponent(pdfPath)}`;
		const targets = () => fetch(`http://127.0.0.1:${chrome.debugPort}/json/list`).then((response) => response.json() as Promise<{ type: string; url: string; webSocketDebuggerUrl: string }[]>);
		let state = '';
		const deadline = Date.now() + 20_000;
		while (state !== 'success' && Date.now() < deadline) {
			await Bun.sleep(250);
			const list = await targets();
			// Chrome's viewer: a `webview` target in branded Chrome, an `iframe` one in Chrome for Testing.
			const viewer = list.find((target) => ['webview', 'iframe'].includes(target.type) && target.url.startsWith('chrome-extension://'));
			if (!list.some((target) => target.type === 'page' && target.url === url) || !viewer) continue;
			const socket = new WebSocket(viewer.webSocketDebuggerUrl);
			await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
			const inside = new Tab(socket);
			state = await inside.eval<string>(`document.querySelector('pdf-viewer')?.loadState_ ?? ''`).catch(() => '');
			inside.close();
		}
		// The board's own tab is still the board.
		expect(await tab.eval<boolean>(`!!document.querySelector('#tab-sent')`)).toBe(true);
		expect(state, JSON.stringify((await targets()).map((target) => [target.type, target.url]))).toBe('success');
	} finally {
		chrome.close();
	}
}, 60_000);
