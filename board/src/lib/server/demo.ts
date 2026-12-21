// Demo pages published by the ui-choice-demo skill (`demo.py publish`), served read-only under
// `/demo/<name>/…` behind the board's login, or on the demo pages' own address (demo-site.ts). The
// pages are HTML an agent wrote: under the board's /demo every answer is sandboxed without
// `allow-same-origin` (security-headers.ts, set for the path by hooks.server.ts and the connection
// guard), so the page runs as an origin of its own, which gets no board cookie and cannot read any
// board answer; the demo address is such an origin already.
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { defaultTreeAdapter, html, parse, type DefaultTreeAdapterTypes } from 'parse5';
import { DEMO_NAME as NAME } from '#lib/board/demo-share-link.ts';
import { withShareButton, type ShareButton } from './demo-share-button.ts';

const TYPES: Record<string, string> = {
	html: 'text/html; charset=utf-8',
	htm: 'text/html; charset=utf-8',
	css: 'text/css; charset=utf-8',
	js: 'text/javascript; charset=utf-8',
	mjs: 'text/javascript; charset=utf-8',
	json: 'application/json',
	txt: 'text/plain; charset=utf-8',
	md: 'text/plain; charset=utf-8',
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	ico: 'image/x-icon',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	pdf: 'application/pdf',
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',
	wasm: 'application/wasm'
};

const missing = () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/** The type a file is served as, by its extension; unknown ones download as bytes. */
export function demoType(file: string): string {
	const dot = file.lastIndexOf('.');
	return (dot >= 0 && TYPES[file.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
}

/** The path's segments after `/demo/`, decoded; null when one could reach outside its folder or
 *  name a hidden file: `.`, `..`, a leading dot, an encoded slash or backslash, a NUL. */
function segments(pathname: string): string[] | null {
	const parts: string[] = [];
	for (const raw of pathname.split('/')) {
		let part: string;
		try {
			part = decodeURIComponent(raw);
		} catch {
			return null;
		}
		if (part.startsWith('.') || /[/\\\0]/.test(part)) return null;
		parts.push(part);
	}
	return parts;
}

/** Whether `rest` (as the address has it) names a demo and stays inside it, before any file is read. */
export function isDemoAddress(rest: string): boolean {
	return demoName(rest) !== null;
}

/** What follows `/demo/` in a board address's path, still percent-encoded, as the demo route and
 *  the login check (hooks.server.ts) both read it. */
export const demoRest = (pathname: string) => pathname.replace(/^\/demo\/?/, '');

/** The demo `rest` (as the address has it) is inside, or null when it names none or could reach
 *  outside its folder. */
export function demoName(rest: string): string | null {
	const parts = segments(rest);
	return parts !== null && NAME.test(parts[0]) ? parts[0] : null;
}

export const isDemoName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value);

function demoFolder(root: string, name: string) {
	const path = realpathSync(join(root, name));
	if (!path.startsWith(root + sep)) return null;
	const stat = statSync(path);
	if (!stat.isDirectory()) return null;
	return { path, modified: stat.mtimeMs, id: `${stat.dev}:${stat.ino}:${stat.birthtimeMs || stat.ctimeMs}` };
}

/** Which folder the demo `name` is right now, as `<device>:<inode>:<created>`: `demo.py publish`
 *  puts a new folder in place each time, so a page published again, or another page under a reused
 *  name, is a different folder. Null when it is not a published demo. */
export function demoFolderId(siteDir: string, name: string): string | null {
	if (!NAME.test(name)) return null;
	try {
		return demoFolder(realpathSync(siteDir), name)?.id ?? null;
	} catch {
		return null;
	}
}

const TITLE_READ_LIMIT = 16 * 1024;

function* htmlNodes(root: DefaultTreeAdapterTypes.ParentNode) {
	const pending = root.childNodes.slice().reverse();
	while (pending.length) {
		const node = pending.pop()!;
		yield node;
		if (defaultTreeAdapter.isElementNode(node) && node.tagName !== 'script' && node.tagName !== 'style') {
			for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
		}
	}
}

function titleText(element: DefaultTreeAdapterTypes.Element): string | null {
	const parts: string[] = [];
	for (const node of htmlNodes(element)) {
		if (defaultTreeAdapter.isTextNode(node)) parts.push(node.value);
	}
	return parts.join('').replace(/\s+/g, ' ').trim() || null;
}

function titleFromHtml(source: string): string | null {
	let title: DefaultTreeAdapterTypes.Element | undefined;
	let heading: DefaultTreeAdapterTypes.Element | undefined;
	for (const node of htmlNodes(parse(source, { sourceCodeLocationInfo: true }))) {
		if (!defaultTreeAdapter.isElementNode(node) || node.namespaceURI !== html.NS.HTML) continue;
		if (node.tagName === 'title') title ??= node;
		if (node.tagName === 'h1') heading ??= node;
		if (title && heading) break;
	}
	// The parser closes open elements at EOF, including a title that crossed the read limit.
	const text = title?.sourceCodeLocation?.endTag ? titleText(title) : null;
	return text ?? (heading?.sourceCodeLocation?.endTag ? titleText(heading) : null);
}

/** Read a bounded prefix of the served index. */
function demoTitle(folder: string): string | null {
	try {
		const index = realpathSync(join(folder, 'index.html'));
		if (!index.startsWith(folder + sep)) return null;
		const fd = openSync(index, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		try {
			if (!fstatSync(fd).isFile()) return null;
			const bytes = Buffer.alloc(TITLE_READ_LIMIT);
			const length = readSync(fd, bytes);
			return titleFromHtml(bytes.toString('utf8', 0, length));
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

/** The published demos: each folder of the site directory a demo address can name, newest change
 *  first. None when the directory cannot be read. */
export function listDemos(siteDir: string): { name: string; id: string; modified: number; title: string | null }[] {
	try {
		const root = realpathSync(siteDir);
		const found: ReturnType<typeof listDemos> = [];
		for (const name of readdirSync(root)) {
			if (!NAME.test(name)) continue;
			try {
				const folder = demoFolder(root, name);
				if (folder) found.push({ name, id: folder.id, modified: folder.modified, title: demoTitle(folder.path) });
			} catch {
				// Gone or unreadable since the directory was read: not listed.
			}
		}
		return found.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

/** The answer to `GET <base><rest>`, `rest` as the address has it (still percent-encoded); `base`
 *  is `/demo/` or `/demo-preview/` on the board's address and `/` on the demo address. A folder's address serves its
 *  `index.html`; nothing is listed. `<base><name>` goes to `<base><name>/` so the page's relative
 *  addresses resolve inside its folder. Anything that is not a file inside the demo's own folder
 *  once links are followed answers 404. With `button` (a logged-in viewer), an HTML file gets the 分享
 *  button (demo-share-button.ts); every other file, and every file without it, is served as it is. */
export async function serveDemo(siteDir: string, rest: string, search: string, base = '/demo/', button?: ShareButton): Promise<Response> {
	const parts = segments(rest);
	if (!parts || !NAME.test(parts[0])) return missing();
	const [name, ...inside] = parts;
	if (inside.at(-1) === '') inside[inside.length - 1] = 'index.html';
	if (inside.some((part) => part === '')) return missing();
	try {
		const root = realpathSync(siteDir);
		const folder = demoFolder(root, name);
		if (!folder) return missing();
		if (!inside.length) return new Response(null, { status: 308, headers: { location: `${base}${name}/${search}` } });
		const file = realpathSync(join(folder.path, ...inside));
		if (!file.startsWith(folder.path + sep) || !statSync(file).isFile()) return missing();
		const type = demoType(file);
		const bytes = await readFile(file);
		return new Response(button && type.startsWith('text/html') ? withShareButton(bytes, name, button) : bytes, { headers: { 'content-type': type } });
	} catch {
		return missing();
	}
}
