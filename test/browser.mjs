// Browser checks (run `npm run build` first, then `node test/browser.mjs`):
// - the local mode in two tabs (values, consent, rules, a room);
// - the bridge: the app in an iframe talking to a stand-in for the
//   Scrawlee page, which answers like the site does.
// Needs Playwright with Chromium installed (not a dependency).

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const dist = new URL('../dist/cdn/', import.meta.url);
const yml = readFileSync(new URL('fixtures/example.yml', import.meta.url), 'utf8');

function serve(routes) {
	const server = createServer((req, res) => {
		const path = new URL(req.url, 'http://x').pathname;
		if (routes[path]) {
			const [type, body] = routes[path];
			res.writeHead(200, { 'content-type': type });
			return res.end(body);
		}
		if (path.endsWith('.js')) {
			try {
				const body = readFileSync(new URL(path.slice(1), dist));
				res.writeHead(200, { 'content-type': 'text/javascript' });
				return res.end(body);
			} catch {}
		}
		res.writeHead(404);
		res.end();
	});
	return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

const page = (script) => ['text/html', `<!doctype html><body><script type="module">${script}</script></body>`];

// ------------------------------------------------------------ local mode
const local = await serve({
	'/': page(`import { cloud } from '/v1.js'; window.cloud = cloud;`),
	'/scrawlee.yml': ['text/yaml', yml]
});
const localUrl = `http://localhost:${local.address().port}/`;

const browser = await chromium.launch();
const ctx = await browser.newContext();
const a = await ctx.newPage();
const b = await ctx.newPage();
const errors = [];
for (const p of [a, b]) p.on('pageerror', (e) => errors.push(e.message));
await a.goto(localUrl);
await b.goto(localUrl);
await a.waitForFunction(() => window.cloud);
await b.waitForFunction(() => window.cloud);

let me = await a.evaluate(() => cloud.ready());
assert.equal(me.mode, 'local');
assert.equal(me.access, null);
assert.equal(me.config.data.counter.value.write, 'add');

// b follows the counter; a's first write opens the consent panel.
await b.evaluate(() => {
	window.seen = [];
	cloud.data('counter').watch((v) => seen.push(v));
});
const added = a.evaluate(() => cloud.data('counter').add(1));
await a.locator('[data-scrawlee-local] >> text=Continue').click();
assert.equal(await added, 1);
me = await a.evaluate(() => cloud.me);
assert.equal(me.access, 'write');
assert.match(me.user.name, /^tester_/);
await b.waitForFunction(() => seen.includes(1));

// Rules, before sending and in the local server.
assert.equal(await a.evaluate(async () => { try { await cloud.data('counter').add(2); } catch (e) { return `${e.code}:${e.details.rule}`; } }), 'rule:step_max');
assert.equal(await a.evaluate(async () => { try { await cloud.data('nope').get(); } catch (e) { return e.code; } }), 'unknown_variable');
assert.equal(await a.evaluate(async () => { try { await cloud.data('grid').set('1,2', 'q'); } catch (e) { return e.code; } }), 'invalid');
assert.equal(await a.evaluate(() => cloud.data('grid').set('1,2', 'x')), 'x');
assert.deepEqual(await a.evaluate(() => cloud.data('grid').entries()), { entries: [{ key: '1,2', value: 'x' }], next: null });
await a.evaluate(() => cloud.data('score').set(10));
assert.equal(await a.evaluate(async () => { try { await cloud.data('score').set(5); } catch (e) { return `${e.code}:${e.details.rule}`; } }), 'rule:increase');
const ranking = await a.evaluate(() => cloud.data('score').ranking());
assert.equal(ranking.entries[0].value, 10);
assert.deepEqual(ranking.me, { rank: 1, value: 10 });

// Own values are each tab's own.
await a.evaluate(() => cloud.data('profile').set({ level: 4 }));
assert.deepEqual(await a.evaluate(() => cloud.data('profile').get()), { level: 4 });

// A room between the two tabs.
const bJoin = b.evaluate(async () => {
	const room = await cloud.room('match').join('abc');
	window.room = room;
	window.got = [];
	room.on('update', (data, from) => got.push({ data, from: from.name }));
	return room.members.length;
});
await b.locator('[data-scrawlee-local] >> text=Continue').click();
assert.equal(await bJoin, 1);
const aMembers = await a.evaluate(async () => {
	const room = await cloud.room('match').join('abc');
	window.room = room;
	return room.members.length;
});
assert.equal(aMembers, 2);
await b.waitForFunction(() => room.members.length === 2);
await a.evaluate(() => room.send('update', { a: 1, b: 2 }));
await b.waitForFunction(() => got.length === 1);
assert.deepEqual((await b.evaluate(() => got[0])).data, { a: 1, b: 2 });
assert.equal(await a.evaluate(() => { try { room.send('update', { a: 'x' }); } catch (e) { return e.code; } }), 'invalid');
await a.evaluate(() => room.state.set('phase', 3));
await b.waitForFunction(() => room.state.get('phase') === 3);
await a.evaluate(() => room.leave());
await b.waitForFunction(() => room.members.length === 1);
assert.deepEqual(errors, []);
console.log('local mode: ok');

// ------------------------------------------------------------ bridge
const appServer = await serve({
	'/': page(`import { cloud } from '/v1.js'; cloud.configure({ site: new URLSearchParams(location.search).get('site') }); window.cloud = cloud;`)
});
const appOrigin = `http://localhost:${appServer.address().port}`;
const config = JSON.parse(readFileSync(new URL('fixtures/example.expected.json', import.meta.url), 'utf8')).config;
// The stand-in for the Scrawl page: the same frames as web/src/lib/cloud.svelte.ts and the API.
const parent = await serve({
	'/': page(`
		const app = ${JSON.stringify(appOrigin)};
		const frame = document.createElement('iframe');
		frame.src = app + '/?site=' + encodeURIComponent(location.origin);
		document.body.append(frame);
		window.got = [];
		const post = (m) => frame.contentWindow.postMessage({ ...m, scrawlee: 'cloud' }, app);
		addEventListener('message', (e) => {
			if (e.source !== frame.contentWindow || e.origin !== app || e.data?.scrawlee !== 'cloud') return;
			const d = e.data;
			got.push(d.t);
			const user = { id: 'u_abc', name: 'alice', kind: 'username' };
			if (d.t === 'hello') { post({ t: 'hello', inside: true, signed_in: true, user, access: 'write', config: ${JSON.stringify(config)} }); post({ t: 'status', status: 'online' }); }
			else if (d.t === 'read') post({ t: 'ok', id: d.id, value: d.path.includes('key=') ? 'x' : 7, updated_at: 1 });
			else if (d.t === 'write' && d.var === 'score') post({ t: 'error', id: d.id, error: { code: 'cloud_rule', message: 'this value can only increase', details: { rule: 'increase' } } });
			else if (d.t === 'write') post({ t: 'ok', id: d.id, value: 8 });
			else if (d.t === 'sub') { post({ t: 'ok', id: d.id, value: 7 }); setTimeout(() => post({ t: 'change', sub: d.id, key: '', value: 9 }), 20); }
			else if (d.t === 'join') {
				post({ t: 'ok', id: d.id, room: { id: 'r_1', kind: d.room, code: null, max_members: 32, members: [{ id: 'u_abc', name: 'alice' }], me: { id: 'u_abc', name: 'alice' }, state: {} } });
				setTimeout(() => post({ t: 'room', room: 'r_1', event: 'join', member: { id: 'u_b', name: null } }), 20);
				setTimeout(() => post({ t: 'msg', room: 'r_1', type: 'signal', data: 'x', from: { id: 'u_b', name: null } }), 40);
			}
			else if (d.t === 'send') got.push('send:' + d.type + ':' + JSON.stringify(d.data));
		});
	`)
});
const site = `http://127.0.0.1:${parent.address().port}`;
const p = await ctx.newPage();
p.on('pageerror', (e) => errors.push(e.message));
await p.goto(site);
await p.waitForFunction(() => document.querySelector('iframe'));
const f = p.frames().find((x) => x.url().startsWith(appOrigin));
await f.waitForFunction(() => window.cloud);
me = await f.evaluate(() => cloud.ready());
assert.equal(me.mode, 'scrawlee');
assert.equal(me.user.name, 'alice');
assert.equal(await f.evaluate(() => cloud.data('counter').get()), 7);
assert.equal(await f.evaluate(() => cloud.data('grid').get('1,2')), 'x');
assert.equal(await f.evaluate(() => cloud.data('counter').add(1)), 8);
assert.equal(await f.evaluate(async () => { try { await cloud.data('score').set(1); } catch (e) { return `${e.code}:${e.details.rule}`; } }), 'rule:increase');
await f.evaluate(() => { window.values = []; cloud.data('counter').watch((v) => values.push(v)); });
await f.waitForFunction(() => values.join() === '7,9');
await f.evaluate(async () => {
	window.room = await cloud.room('lobby').join();
	window.signals = [];
	room.on('signal', (d, from) => signals.push(d));
});
await f.waitForFunction(() => room.members.length === 2 && signals[0] === 'x');
await f.evaluate(() => room.send('signal', 'y'));
await p.waitForFunction(() => got.includes('send:signal:"y"'));
assert.deepEqual(errors, []);
console.log('bridge: ok');

await browser.close();
for (const s of [local, appServer, parent]) s.close();
