// The local mode, for a Scrawl running on a development server: Scrawlee's
// cloud, played in the browser. Values stay in this browser (localStorage),
// each tab is another person (so a few tabs can share a room), the rules of
// the `scrawlee.yml` the dev server serves apply with Scrawlee's messages,
// and a small panel stands in for the consent panel. Nothing is sent
// anywhere.

import { askConsent, type NameChoice } from './consent.ts';
import { CloudError, invalid } from './errors.ts';
import type { Frame, Hello, Link } from './links.ts';
import { apply, check, initial, target, type Op } from './rules.ts';
import type { Access, Config, Person, Rate, Ty, Variable } from './types.ts';
import { problemText, readConfig } from './yaml.ts';

const PER: Record<Rate['per'], number> = { s: 1_000, min: 60_000, hour: 3_600_000, day: 86_400_000 };
const PERSON_WRITES_PER_MIN = 120;
const PERSON_MESSAGES_PER_SEC = 20;
const MESSAGE_BYTES = 1024;
/** A member whose tab stopped answering for this long has left. */
const STALE = 12_000;
const BEAT = 4_000;

interface Stored {
	values: Record<string, Record<string, Record<string, unknown>>>;
	people: Record<string, { name: string | null }>;
	rooms: Record<string, StoredRoom>;
}
interface StoredRoom {
	kind: string;
	code: string | null;
	state: Record<string, unknown>;
	members: Record<string, { name: string | null; seen: number; joined: number }>;
}
interface Grant {
	name: NameChoice;
	access: Access;
}
interface Sub {
	var: string;
	owner: string;
	key: string | undefined;
}
type Wire =
	| { k: 'value'; var: string; owner: string; key: string; value: unknown }
	| { k: 'room'; room: string; to?: string; except?: string; body: Frame };

function rand(n: number) {
	const a = new Uint8Array(n);
	crypto.getRandomValues(a);
	return Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('');
}

function session<T>(key: string, make: () => T): T {
	try {
		const raw = sessionStorage.getItem(key);
		if (raw) return JSON.parse(raw) as T;
		const v = make();
		sessionStorage.setItem(key, JSON.stringify(v));
		return v;
	} catch {
		return make();
	}
}

/** Finds the config: given, or `scrawlee.yml` next to the page or at the root. */
export async function localConfig(given: Config | string | undefined): Promise<Config | null> {
	let text: string | null = typeof given === 'string' ? given : null;
	if (given && typeof given === 'object') return given;
	if (text === null) {
		for (const url of [new URL('scrawlee.yml', location.href).href, new URL('/scrawlee.yml', location.href).href]) {
			try {
				const r = await fetch(url, { cache: 'no-store' });
				const type = r.headers.get('content-type') ?? '';
				if (r.ok && !type.includes('html')) {
					text = await r.text();
					break;
				}
			} catch {
				// Try the next place.
			}
		}
	}
	if (text === null) {
		console.warn('[scrawlee] Local mode: no scrawlee.yml found next to the page or at the root. Values are not checked, and every variable is shared.');
		return null;
	}
	const r = readConfig(text);
	if ('problems' in r) {
		console.error(`[scrawlee] scrawlee.yml has problems (Scrawlee would refuse to publish it):\n${r.problems.map(problemText).join('\n')}`);
		return null;
	}
	return r.config;
}

/** Any variable, when there is no config: shared, any value. */
const LOOSE: Variable = { scope: 'shared', value: { type: 'string', max_length: 1e9 }, who: 'everyone' };

export class LocalLink implements Link {
	readonly mode = 'local';
	onFrame: (f: Frame) => void = () => {};
	#config: Config | null;
	#key: string;
	#me: { id: string; n: string };
	#grant: Grant | null;
	#grantKey: string;
	#channel: BroadcastChannel | null = null;
	#subs = new Map<number, Sub>();
	#rooms = new Map<string, { kind: string; me: string }>();
	#waiting: Frame[] = [];
	#asking = false;
	#rates = new Map<string, [number, number]>();
	#beat: ReturnType<typeof setInterval> | null = null;

	constructor(config: Config | null, space: string) {
		this.#config = config;
		this.#key = `scrawlee-local:${space}`;
		this.#me = session('scrawlee-local-person', () => ({ id: `u_${rand(20)}`, n: rand(4) }));
		this.#grantKey = `scrawlee-local-grant:${space}`;
		this.#grant = session<Grant | null>(this.#grantKey, () => null);
	}

	// ------------------------------------------------------------ storage

	#load(): Stored {
		try {
			const s = JSON.parse(localStorage.getItem(this.#key) ?? 'null') as Stored | null;
			if (s?.values && s.people && s.rooms) return s;
		} catch {
			// Start empty.
		}
		return { values: {}, people: {}, rooms: {} };
	}

	#save(s: Stored) {
		try {
			localStorage.setItem(this.#key, JSON.stringify(s));
		} catch {
			throw new CloudError('quota', 'the browser storage for the local mode is full');
		}
	}

	/** Erases what the local mode stored (every tab's). */
	reset() {
		try {
			localStorage.removeItem(this.#key);
		} catch {
			// Nothing stored.
		}
	}

	// ------------------------------------------------------------ people

	#person(): Person | null {
		const g = this.#grant;
		if (!g || g.access === 'none') return null;
		return { id: this.#me.id, name: this.#name(g.name) };
	}

	#name(choice: NameChoice): string | null {
		if (!this.#config?.ask_name && this.#config) return null;
		if (choice === 'username') return `tester_${this.#me.n}`;
		if (choice === 'anon') return `anon_${this.#me.n}${this.#me.id.slice(2, 6)}`;
		return null;
	}

	#hello(): Hello {
		const g = this.#grant;
		return { inside: true, signed_in: true, user: this.#person(), access: g ? g.access : null, config: this.#config };
	}

	async start(): Promise<Hello> {
		if (typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(this.#key);
			this.#channel.onmessage = (e) => this.#hear(e.data as Wire);
		}
		this.#beat = setInterval(() => this.#heartbeat(), BEAT);
		addEventListener('pagehide', () => {
			for (const room of [...this.#rooms.keys()]) this.#leave(room);
		});
		setTimeout(() => this.onFrame({ t: 'status', status: 'online' }));
		return this.#hello();
	}

	close() {
		for (const room of [...this.#rooms.keys()]) this.#leave(room);
		if (this.#beat) clearInterval(this.#beat);
		this.#channel?.close();
	}

	// ------------------------------------------------------------ commands

	send(cmd: Frame) {
		const id = cmd.id as number | undefined;
		try {
			if (cmd.t === 'ask') return void this.#ask();
			if (['write', 'join', 'send', 'state'].includes(cmd.t)) {
				if (this.#config?.sign_in === 'none') throw new CloudError('no_access', "This Scrawl's cloud data is read only.");
				if (!this.#grant) {
					this.#waiting.push(cmd);
					return void this.#ask();
				}
				if (this.#grant.access !== 'write') throw new CloudError('no_access', 'Saving is off for this Scrawl.');
			}
			const out = this.#run(cmd);
			if (id !== undefined && out !== undefined) this.onFrame({ ...out, t: 'ok', id });
		} catch (e) {
			const err = e instanceof CloudError ? e : new CloudError('invalid', String(e));
			this.onFrame({ t: 'error', id: id ?? null, error: { code: err.code, message: err.message, details: err.details, retry_after: err.retryAfter } });
		}
	}

	async #ask() {
		if (this.#asking) return;
		this.#asking = true;
		const answer = await askConsent(this.#config?.ask_name ?? true, this.#config?.sign_in !== 'none');
		this.#asking = false;
		if (answer) {
			this.#grant = answer;
			try {
				sessionStorage.setItem(this.#grantKey, JSON.stringify(answer));
			} catch {
				// Kept for this page only.
			}
			const s = this.#load();
			s.people[this.#me.id] = { name: this.#name(answer.name) };
			this.#save(s);
		}
		this.onFrame({ t: 'grant', ...this.#hello() });
		const waiting = this.#waiting.splice(0);
		for (const cmd of waiting) {
			if (answer) this.send(cmd);
			else if (cmd.id !== undefined) this.onFrame({ t: 'error', id: cmd.id, error: { code: 'no_access', message: 'Not allowed for now.' } });
		}
	}

	#variable(name: string): Variable {
		if (!this.#config) return LOOSE;
		const v = this.#config.data[name];
		if (!v) throw new CloudError('unknown_variable', `${name} is not declared in scrawlee.yml`);
		return v;
	}

	#owner(v: Variable, user: string | undefined): string {
		if (v.scope === 'shared') return '0';
		if (v.scope === 'own') {
			if (user && user !== this.#me.id) throw new CloudError('no_access', "Someone else's own data is only theirs.");
			if (!this.#grant || this.#grant.access === 'none') throw new CloudError('no_access', 'Choose what this Scrawl may use first.');
			return this.#me.id;
		}
		return user ?? this.#me.id;
	}

	#rate(what: string, count: number, per: number) {
		const now = Date.now();
		const w = this.#rates.get(what);
		if (!w || now - w[0] >= per) this.#rates.set(what, [now, 1]);
		else if (++w[1] > count) throw new CloudError('rate_limited', 'too many requests', undefined, Math.max(1, Math.ceil((w[0] + per - now) / 1000)));
	}

	#run(cmd: Frame): Record<string, unknown> | undefined {
		switch (cmd.t) {
			case 'sub': {
				const v = this.#variable(String(cmd.var));
				const owner = this.#owner(v, cmd.user as string | undefined);
				const key = cmd.key as string | undefined;
				const stored = this.#load().values[String(cmd.var)]?.[owner] ?? {};
				let value: unknown;
				if (v.value.type === 'map' && key === undefined) value = Object.fromEntries(Object.entries(stored).slice(0, 100));
				else {
					const t = target(v, key);
					value = t.key in stored ? stored[t.key] : initial(t.ty);
				}
				this.#subs.set(cmd.id as number, { var: String(cmd.var), owner, key });
				return { value };
			}
			case 'unsub':
				this.#subs.delete(cmd.id as number);
				return {};
			case 'read':
				return this.#read(String(cmd.path));
			case 'write':
				return this.#write(String(cmd.var), cmd.op as Op, cmd.key as string | undefined, cmd.value);
			case 'join':
				return this.#join(String(cmd.room), cmd.code as string | undefined);
			case 'leave':
				this.#leave(String(cmd.room));
				return undefined;
			case 'send':
				this.#message(String(cmd.room), String(cmd.type), cmd.data, cmd.to as string | undefined);
				return undefined;
			case 'state':
				return this.#state(String(cmd.room), String(cmd.name), cmd.op as Op, cmd.value);
		}
		return undefined;
	}

	#read(path: string): Record<string, unknown> {
		const url = new URL(path, 'http://local/');
		const parts = url.pathname.split('/').filter(Boolean);
		const name = decodeURIComponent(parts[1] ?? '');
		const v = this.#variable(name);
		const q = url.searchParams;
		const owner = this.#owner(v, q.get('user') ?? undefined);
		const s = this.#load();
		const stored = s.values[name]?.[owner] ?? {};
		if (parts[2] === 'entries') {
			if (v.value.type !== 'map') throw invalid('only a map has entries');
			const after = q.get('after') ?? '';
			const limit = Math.min(100, Math.max(1, Number(q.get('limit') ?? 100)));
			const keys = Object.keys(stored).filter((k) => k > after).sort();
			const page = keys.slice(0, limit);
			return { entries: page.map((key) => ({ key, value: stored[key] })), next: keys.length > limit ? page.at(-1) : null };
		}
		if (parts[2] === 'ranking') {
			if (!v.rank) throw invalid(`${name} is not ranked`);
			const limit = Math.min(100, Math.max(1, Number(q.get('limit') ?? 10)));
			const all = Object.entries(s.values[name] ?? {})
				.filter(([o, vals]) => o !== '0' && typeof vals[''] === 'number')
				.map(([o, vals]) => ({ id: o, value: vals[''] as number }))
				.sort((a, b) => (v.rank === 'asc' ? a.value - b.value : b.value - a.value));
			const person = (id: string) => ({ id, name: s.people[id]?.name ?? null });
			const i = all.findIndex((x) => x.id === this.#me.id);
			return {
				entries: all.slice(0, limit).map((x, n) => ({ rank: n + 1, user: person(x.id), value: x.value })),
				me: i < 0 ? null : { rank: i + 1, value: all[i]!.value }
			};
		}
		const t = target(v, q.get('key') ?? undefined);
		return t.key in stored ? { value: stored[t.key], updated_at: null } : { value: initial(t.ty), updated_at: null };
	}

	#write(name: string, op: Op, key: string | undefined, value: unknown): Record<string, unknown> {
		const v = this.#variable(name);
		if (v.rate) this.#rate(`v:${name}`, v.rate.count, PER[v.rate.per]);
		this.#rate('*', PERSON_WRITES_PER_MIN, 60_000);
		const owner = v.scope === 'shared' ? '0' : this.#me.id;
		const t = target(v, key);
		const s = this.#load();
		const vals = ((s.values[name] ??= {})[owner] ??= {});
		const old = t.key in vals ? vals[t.key] : undefined;
		if (this.#config && v.value.type === 'map' && old === undefined && op !== 'delete' && Object.keys(vals).length >= v.value.max_entries) {
			throw new CloudError('rule', `${name} holds ${v.value.max_entries} entries at most`, { rule: 'max_entries' });
		}
		const next = this.#config ? apply(t.ty, op, old, value) : op === 'delete' ? undefined : op === 'add' ? Number(old ?? 0) + Number(value) : value;
		if (next === undefined) delete vals[t.key];
		else vals[t.key] = next;
		this.#save(s);
		const shown = next === undefined ? initial(t.ty) : next;
		this.#hear({ k: 'value', var: name, owner, key: t.key, value: shown });
		this.#channel?.postMessage({ k: 'value', var: name, owner, key: t.key, value: shown } satisfies Wire);
		return { value: shown };
	}

	// ------------------------------------------------------------ rooms

	#kind(kind: string) {
		const k = this.#config?.rooms[kind];
		if (this.#config && !k) throw new CloudError('unknown_room', `${kind} is not a kind of room in scrawlee.yml`);
		return k ?? { max_members: 64, state: {}, messages: {} };
	}

	/** Drops members whose tab stopped (with a leave event). */
	#sweep(s: Stored, room: string) {
		const r = s.rooms[room];
		if (!r) return;
		const now = Date.now();
		for (const [id, m] of Object.entries(r.members)) {
			if (now - m.seen > STALE && !(this.#rooms.has(room) && id === this.#me.id)) {
				delete r.members[id];
				this.#broadcast(room, { t: 'room', room, event: 'leave', member: { id, name: m.name } });
			}
		}
		if (!Object.keys(r.members).length) delete s.rooms[room];
	}

	#join(kind: string, code: string | undefined): Record<string, unknown> {
		const k = this.#kind(kind);
		if (code !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(code)) throw invalid('a room code has 1 to 32 letters, digits, - or _');
		const s = this.#load();
		for (const id of Object.keys(s.rooms)) this.#sweep(s, id);
		let room = Object.entries(s.rooms).find(([, r]) =>
			code !== undefined ? r.kind === kind && r.code === code : r.kind === kind && r.code === null && Object.keys(r.members).length < k.max_members
		)?.[0];
		if (!room) {
			room = `r_${rand(16)}`;
			s.rooms[room] = { kind, code: code ?? null, state: Object.fromEntries(Object.entries(k.state).map(([n, ty]) => [n, initial(ty)])), members: {} };
		}
		const r = s.rooms[room]!;
		const me = this.#person() ?? { id: this.#me.id, name: null };
		const already = me.id in r.members;
		if (!already && Object.keys(r.members).length >= k.max_members) throw new CloudError('room_full', 'this room is full');
		r.members[me.id] = { name: me.name, seen: Date.now(), joined: r.members[me.id]?.joined ?? Date.now() };
		this.#save(s);
		this.#rooms.set(room, { kind, me: me.id });
		if (!already) this.#broadcast(room, { t: 'room', room, event: 'join', member: me }, undefined, me.id);
		const members = Object.entries(r.members)
			.sort((a, b) => a[1].joined - b[1].joined)
			.map(([id, m]) => ({ id, name: m.name }));
		return { room: { id: room, kind, code: r.code, max_members: k.max_members, members, me, state: r.state } };
	}

	#leave(room: string) {
		if (!this.#rooms.delete(room)) return;
		const s = this.#load();
		const r = s.rooms[room];
		const m = r?.members[this.#me.id];
		if (!r || !m) return;
		delete r.members[this.#me.id];
		if (!Object.keys(r.members).length) delete s.rooms[room];
		this.#save(s);
		this.#broadcast(room, { t: 'room', room, event: 'leave', member: { id: this.#me.id, name: m.name } });
	}

	#heartbeat() {
		if (!this.#rooms.size) return;
		const s = this.#load();
		for (const room of this.#rooms.keys()) {
			const m = s.rooms[room]?.members[this.#me.id];
			if (m) m.seen = Date.now();
			this.#sweep(s, room);
		}
		this.#save(s);
	}

	#message(room: string, type: string, data: unknown, to: string | undefined) {
		const joined = this.#rooms.get(room);
		if (!joined) throw new CloudError('not_found', 'room not found');
		const m = this.#kind(joined.kind).messages[type];
		if (this.#config && !m) throw new CloudError('unknown_message', `${type} is not a message of this room`);
		if (m) {
			const e = check(m.value, data);
			if (e) throw invalid(e);
			this.#rate(`m:${room}:${type}`, m.rate.count, PER[m.rate.per]);
		}
		if (JSON.stringify(data ?? null).length > MESSAGE_BYTES) throw invalid('this message is too large');
		this.#rate('m', PERSON_MESSAGES_PER_SEC, 1_000);
		const name = this.#load().rooms[room]?.members[joined.me]?.name ?? null;
		this.#broadcast(room, { t: 'msg', room, type, data, from: { id: joined.me, name } }, to, joined.me);
	}

	#state(room: string, name: string, op: Op, value: unknown): Record<string, unknown> {
		const joined = this.#rooms.get(room);
		const s = this.#load();
		const r = s.rooms[room];
		if (!joined || !r) throw new CloudError('not_found', 'room not found');
		const ty: Ty | undefined = this.#kind(joined.kind).state[name];
		if (this.#config && !ty) throw new CloudError('unknown_variable', `${name} is not in this room's state`);
		const old = r.state[name] ?? undefined;
		const next = ty ? (apply(ty, op, old === null ? undefined : old, value) ?? initial(ty)) : op === 'delete' ? null : value;
		r.state[name] = next;
		this.#save(s);
		this.#broadcast(room, { t: 'state', room, name, value: next });
		return { value: next };
	}

	// ------------------------------------------------------------ fan-out

	#broadcast(room: string, body: Frame, to?: string, except?: string) {
		const w: Wire = { k: 'room', room, body };
		if (to !== undefined) w.to = to;
		if (except !== undefined) w.except = except;
		this.#hear(w);
		this.#channel?.postMessage(w);
	}

	#hear(w: Wire) {
		if (w.k === 'value') {
			for (const [id, sub] of this.#subs) {
				if (sub.var === w.var && sub.owner === w.owner && (sub.key === undefined || sub.key === w.key)) {
					this.onFrame({ t: 'change', sub: id, key: w.key, value: w.value });
				}
			}
			return;
		}
		const joined = this.#rooms.get(w.room);
		if (!joined) return;
		if ((w.to !== undefined && w.to !== joined.me) || w.except === joined.me) return;
		this.onFrame(w.body);
	}
}
