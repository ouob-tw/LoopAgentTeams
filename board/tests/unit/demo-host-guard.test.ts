// The connection guard decides which requests are to the demo address, before adapter-node serves
// its own files: the host is read as adapter-node reads it and compared as URLs write it, and only
// the guard's own mark tells SvelteKit.
import { afterEach, expect, test } from 'bun:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseAddressList } from '../../src/lib/server/client-address.ts';
import { guardConnection } from '../../src/lib/server/connection-guard.ts';
import { securityHeaders } from '../../src/lib/server/security-headers.ts';

const settings = { allowedSources: parseAddressList('127.0.0.1', 'test'), trustedProxies: parseAddressList('', 'test'), demoHost: 'demo.example.test' };

function guarded(headers: Record<string, string>, url = '/_app/version.json') {
	const req = { url, headers: { ...headers }, method: 'GET', socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
	const set: Record<string, string> = {};
	const res = { setHeader: (name: string, value: string) => (set[name] = value) } as unknown as ServerResponse;
	expect(guardConnection(req, res, settings)).toBe(true);
	return { url: req.url, mark: req.headers['x-lat-demo-address'], set };
}

afterEach(() => {
	delete process.env.HOST_HEADER;
});

test('the demo host however written goes on under the demo prefix, marked, with the demo headers', () => {
	for (const host of ['demo.example.test', 'DEMO.example.test', 'demo.example.test:443', 'demo.example.test:0443']) {
		expect({ host, ...guarded({ host }) }).toMatchObject({ host, url: '/__demo-host/_app/version.json', mark: '1' });
	}
	const { set } = guarded({ host: 'demo.example.test' });
	expect([set['cache-control'], set['x-frame-options'], set['content-security-policy']]).toEqual(['no-store', 'SAMEORIGIN', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'"]);
});

test('another host, or another port, is the board: not rewritten, and a mark the client sent is removed', () => {
	for (const host of ['board.example.test', 'demo.example.test:8443', 'demo.example.test.evil', 'bad host']) {
		const answer = guarded({ host, 'x-lat-demo-address': '1' });
		expect({ host, ...answer }).toMatchObject({ host, url: '/_app/version.json', mark: undefined });
		expect([host, answer.set['x-frame-options'], answer.set['content-security-policy']]).toEqual([host, 'DENY', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"]);
	}
	expect(guarded({ host: 'board.example.test' }, '/demo/d1/').set['x-frame-options']).toBe('DENY');
});

test('with HOST_HEADER the host comes from it, and from Host when it is not sent, as adapter-node does', () => {
	process.env.HOST_HEADER = 'X-Forwarded-Host';
	expect(guarded({ host: 'board.example.test', 'x-forwarded-host': 'demo.example.test' }).mark).toBe('1');
	expect(guarded({ host: 'demo.example.test' }).mark).toBe('1');
	expect(guarded({ host: 'demo.example.test', 'x-forwarded-host': 'board.example.test' }).mark).toBeUndefined();
});

test('the connection defaults to private preview headers and the authenticated policy adds a sandbox', () => {
	const { set } = guarded({ host: 'board.example.test' }, '/demo-preview/d1/');
	expect(set).toMatchObject({
		'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
		'x-frame-options': 'DENY',
		'x-content-type-options': 'nosniff',
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer'
	});
	expect(Object.fromEntries(securityHeaders(true, 'default-src *', 'preview'))).toEqual({
		'content-security-policy': "sandbox allow-scripts allow-popups; frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
		'x-frame-options': 'SAMEORIGIN',
		'x-content-type-options': 'nosniff',
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer',
		'strict-transport-security': 'max-age=31536000'
	});
});
