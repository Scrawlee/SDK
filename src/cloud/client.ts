// The `cloud` object: what a Scrawl stores and shares through Scrawlee.
// Nothing runs when the package is imported (pages rendered on a server or
// at build time import it too); the first call in a browser connects.

import { CloudError, fromWire } from './errors.ts';
import { BridgeLink, RemoteLink, type Frame, type Hello, type Link } from './links.ts';
import { BRIDGE_WAIT, SITE, withoutEndSlashes } from '../site.ts';
import { apply, check, target, type Op } from './rules.ts';
import type { Config, Me, Mode, Person, Status, Variable } from './types.ts';

export interface CloudOptions {
	/** `auto` (default) finds where the Scrawl runs; `local` always uses the local mode. */
	mode?: 'auto' | 'local';
	/** Scrawlee's address (for tests and test servers). */
	site?: string;
	/** The Scrawl's id, when it cannot be read from the address (outside `<id>.scrawlee.me`). */
	scrawl?: string;
	/** Local mode: the config to use instead of the `scrawlee.yml` the dev server serves (its text, or as Scrawlee reads it). */
	config?: Config | string;
	/** How long to wait for the Scrawlee page to answer, in milliseconds. */
	timeout?: number;
}

const APP_DOMAIN = '.scrawlee.me';
const CALL_TIMEOUT = 20_000;

function isLocalHost(): boolean {
	if (location.protocol === 'file:') return true;
	const h = location.hostname;
	return (
		h === 'localhost' ||
		h.endsWith('.localhost') ||
		h.endsWith('.local') ||
		h === '[::1]' ||
		/^127\./.test(h) ||
		/^10\./.test(h) ||
		/^192\.168\./.test(h) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(h)
	);
}

type Listener = (...args: never[]) => void;

class Emitter {
	#on = new Map<string, Set<Listener>>();
	on(event: string, cb: Listener): () => void {
		let set = this.#on.get(event);
		if (!set) this.#on.set(event, (set = new Set()));
		set.add(cb);
		return () => set.delete(cb);
	}
	emit(event: string, ...args: unknown[]) {
		for (const cb of [...(this.#on.get(event) ?? [])]) {
			try {
				(cb as (...a: unknown[]) => void)(...args);
			} catch (e) {
				console.error(e);
			}
		}
	}
}

interface Pending {
	resolve: (v: Record<string, unknown>) => void;
	reject: (e: CloudError) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface Watch {
	cmd: Frame;
	onValue: (value: unknown) => void;
	onChange: (key: string, value: unknown) => void;
}

export class Cloud {
	#options: CloudOptions = {};
	#starting: Promise<Me> | null = null;
	#link: Link | null = null;
	#me: Me | null = null;
	#status: Status = 'connecting';
	#events = new Emitter();
	#next = 1;
	#pending = new Map<number, Pending>();
	#watches = new Map<number, Watch>();
	#rooms = new Map<string, Room>();
	#data = new Map<string, Data>();
	#wasOnline = false;

	/** Changes how the package connects. Call it before anything else. */
	configure(options: CloudOptions) {
		if (this.#starting) throw new Error('cloud.configure() must come before the first call');
		this.#options = { ...this.#options, ...options };
	}

	/** Who is here and what they allowed. Connects on the first call; never opens a panel by itself. */
	ready(): Promise<Me> {
		this.#starting ??= this.#start();
		return this.#starting;
	}

	/** What `ready()` gave, kept up to date (`null` before it resolved). */
	get me(): Me | null {
		return this.#me;
	}

	get status(): Status {
		return this.#status;
	}

	get mode(): Mode | null {
		return this.#me?.mode ?? null;
	}

	/**
	 * Asks the person what this Scrawl may use (the consent panel), when the
	 * Scrawl decides: a button, a "save" moment. Resolves with their answer.
	 * Writing does it by itself the first time.
	 */
	async ask(): Promise<Me> {
		const me = await this.ready();
		if (me.mode !== 'scrawlee' && me.mode !== 'local') return me;
		return new Promise((resolve) => {
			const off = this.#events.on('access', (m: Me) => {
				off();
				resolve(m);
			});
			this.#link!.send({ t: 'ask' });
		});
	}

	/**
	 * - `status`: `online`, `offline` (reconnecting by itself), `read-only`, `unavailable`;
	 * - `access`: the person changed their choices (`me`);
	 * - `erased`: the person erased their data in this Scrawl;
	 * - `error`: an error that answers no call (a refused room message).
	 */
	on(event: 'status', cb: (status: Status) => void): () => void;
	on(event: 'access', cb: (me: Me) => void): () => void;
	on(event: 'erased', cb: () => void): () => void;
	on(event: 'error', cb: (error: CloudError) => void): () => void;
	on(event: string, cb: Listener): () => void {
		return this.#events.on(event, cb);
	}

	/** A value declared under `cloud.data` in `scrawlee.yml`. */
	data<T = unknown>(name: string): Data<T> {
		let d = this.#data.get(name);
		if (!d) this.#data.set(name, (d = new Data(this, name)));
		return d as Data<T>;
	}

	/** A kind of room declared under `cloud.rooms`. */
	room(kind: string): RoomKind {
		return new RoomKind(this, kind);
	}

	/** Local mode only: erases what every tab stored. */
	async resetLocalData() {
		await this.ready();
		const link = this.#link as (Link & { reset?: () => void }) | null;
		if (link?.mode === 'local') link.reset?.();
	}

	// ------------------------------------------------------------ inside

	async #start(): Promise<Me> {
		if (typeof window === 'undefined') throw new CloudError('unavailable', 'cloud data works in a browser only');
		const o = this.#options;
		const site = withoutEndSlashes(o.site ?? SITE);
		const host = location.hostname;
		const scrawl = o.scrawl ?? (host.endsWith(APP_DOMAIN) ? host.slice(0, -APP_DOMAIN.length).split('.').at(-1) : undefined);
		let link: Link | null = null;
		let hello: Hello | null = null;
		// The local mode is loaded only when used (Scrawls online never fetch it).
		const local = async () => {
			const m = await import('./local.ts');
			return new m.LocalLink(await m.localConfig(o.config), o.scrawl ?? 'default');
		};
		if (o.mode === 'local') link = await local();
		else if (window.parent !== window) {
			const bridge = new BridgeLink(site, o.timeout ?? BRIDGE_WAIT);
			bridge.onFrame = (f) => this.#frame(f);
			try {
				hello = await bridge.start();
				link = bridge;
			} catch {
				link = null;
			}
		}
		if (!link && o.mode !== 'local') {
			if (scrawl) link = new RemoteLink(site, scrawl);
			else if (isLocalHost()) link = await local();
		}
		if (!link) {
			this.#link = null;
			this.#setStatus('unavailable');
			return (this.#me = { mode: 'unavailable', inside: false, signedIn: false, user: null, access: null, config: null });
		}
		this.#link = link;
		link.onFrame = (f) => this.#frame(f);
		hello ??= await link.start();
		this.#me = this.#toMe(hello, link.mode);
		if (link.mode === 'outside') this.#setStatus('read-only');
		if (link.mode === 'local') console.info('[scrawlee] Local mode: cloud data is kept in this browser, and each tab is another person.');
		return this.#me;
	}

	#toMe(h: Hello, mode: Mode): Me {
		return { mode, inside: h.inside, signedIn: h.signed_in, user: h.user ?? null, access: h.access ?? null, config: h.config ?? this.#me?.config ?? null };
	}

	#setStatus(s: Status) {
		if (this.#status === s) return;
		this.#status = s;
		this.#events.emit('status', s);
	}

	#frame(f: Frame) {
		switch (f.t) {
			case 'ok':
			case 'error': {
				const id = f.id as number | null | undefined;
				const p = id == null ? undefined : this.#pending.get(id);
				if (!p) {
					if (f.t === 'error') {
						const err = fromWire(f.error);
						for (const r of this.#rooms.values()) r._error(err);
						this.#events.emit('error', err);
					}
					return;
				}
				this.#pending.delete(id!);
				clearTimeout(p.timer);
				if (f.t === 'ok') p.resolve(f);
				else p.reject(fromWire(f.error));
				return;
			}
			case 'change': {
				const w = this.#watches.get(f.sub as number);
				w?.onChange(String(f.key ?? ''), f.value);
				return;
			}
			case 'status': {
				const online = f.status === 'online';
				if (this.#me?.mode !== 'outside') this.#setStatus(online ? 'online' : 'offline');
				if (online && this.#wasOnline) void this.#restore();
				if (online) this.#wasOnline = true;
				return;
			}
			case 'grant': {
				if (!this.#link) return;
				this.#me = this.#toMe(f as unknown as Hello, this.#link.mode);
				this.#events.emit('access', this.#me);
				return;
			}
			case 'erased':
				this.#events.emit('erased');
				return;
			case 'room':
			case 'msg':
			case 'state':
				this.#rooms.get(String(f.room))?._frame(f);
				return;
		}
	}

	/** After a reconnection: subscribe and join again. */
	async #restore() {
		for (const [id, w] of this.#watches) {
			this._call({ ...w.cmd, id }, true)
				.then((r) => w.onValue(r.value))
				.catch(() => {});
		}
		for (const r of [...this.#rooms.values()]) void r._rejoin();
	}

	/** @internal Sends a command and waits for its answer. */
	async _call(cmd: Frame, keepId = false): Promise<Record<string, unknown>> {
		await this.ready();
		const link = this.#link;
		if (!link) throw new CloudError('unavailable', 'Scrawlee is not reachable from here: open the Scrawl on Scrawlee, or run it on a local server.');
		const id = keepId ? (cmd.id as number) : this.#next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new CloudError('timeout', 'Scrawlee did not answer in time.'));
			}, CALL_TIMEOUT);
			this.#pending.set(id, { resolve, reject, timer });
			link.send({ ...cmd, id });
		});
	}

	/** @internal Sends a command that gets no answer. */
	async _post(cmd: Frame) {
		await this.ready();
		this.#link?.send(cmd);
	}

	/** @internal */
	_writable() {
		const me = this.#me;
		if (!me || me.mode === 'unavailable') throw new CloudError('unavailable', 'Scrawlee is not reachable from here.');
		if (me.mode === 'outside') throw new CloudError('read_only', 'Opened outside Scrawlee, this Scrawl can only read. Open it on Scrawlee to save.');
	}

	/** @internal The variable as declared, when the config is known. */
	_variable(name: string): Variable | null {
		const c = this.#me?.config;
		if (!c) return null;
		const v = c.data[name];
		if (!v) throw new CloudError('unknown_variable', `${name} is not declared in scrawlee.yml`);
		return v;
	}

	/** @internal */
	_config(): Config | null {
		return this.#me?.config ?? null;
	}

	/** @internal Starts following something; returns the way to stop. */
	_watch(cmd: Frame, onValue: (v: unknown) => void, onChange: (key: string, v: unknown) => void): () => void {
		const id = this.#next++;
		let stopped = false;
		this.#watches.set(id, { cmd, onValue, onChange });
		this._call({ ...cmd, id }, true)
			.then((r) => {
				if (!stopped) onValue(r.value);
			})
			.catch((e: CloudError) => {
				this.#watches.delete(id);
				if (!stopped) this.#events.emit('error', e);
			});
		return () => {
			if (stopped) return;
			stopped = true;
			if (this.#watches.delete(id)) void this._post({ t: 'unsub', id });
		};
	}

	/** @internal */
	_room(room: Room, add: boolean) {
		if (add) this.#rooms.set(room.id, room);
		else this.#rooms.delete(room.id);
	}
}

// ---------------------------------------------------------------- values

type Unsubscribe = () => void;

export interface ReadOptions {
	/** A map entry. */
	key?: string;
	/** Someone else's public value (their `id`). */
	user?: string;
}

export interface Entry<T> {
	key: string;
	value: T;
}

export interface RankEntry {
	rank: number;
	user: Person;
	value: number;
}

/**
 * A value of `scrawlee.yml`. Its scope decides whose it is: `shared` (one
 * for everyone), `own` (each person's, only them) or `public` (each
 * person's, everyone may read it). A `map` is read and written by key.
 */
export class Data<T = unknown> {
	#cloud: Cloud;
	readonly name: string;

	constructor(cloud: Cloud, name: string) {
		this.#cloud = cloud;
		this.name = name;
	}

	#path(suffix: string, q: Record<string, string | number | undefined>) {
		const params = new URLSearchParams();
		for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, String(v));
		const s = params.toString();
		return `data/${encodeURIComponent(this.name)}${suffix}${s ? `?${s}` : ''}`;
	}

	/** The value now (a map: one entry, `get('key')`). */
	async get(key?: string | ReadOptions): Promise<T> {
		const o: ReadOptions = typeof key === 'string' ? { key } : (key ?? {});
		await this.#cloud.ready();
		const v = this.#cloud._variable(this.name);
		if (v) target(v, o.key);
		const r = await this.#cloud._call({ t: 'read', path: this.#path('', { key: o.key, user: o.user }) });
		return r.value as T;
	}

	/** Sets the value (a map: `set(key, value)`). */
	set(value: T): Promise<T>;
	set(key: string, value: unknown): Promise<unknown>;
	set(...args: unknown[]): Promise<unknown> {
		return this.#write('set', args);
	}

	/** Adds to a number (negative to take away; a map: `add(key, n)`). */
	add(n: number): Promise<number>;
	add(key: string, n: number): Promise<number>;
	add(...args: unknown[]): Promise<number> {
		return this.#write('add', args) as Promise<number>;
	}

	/** Deletes the value, back to its default (a map: `delete(key)`). */
	delete(key?: string): Promise<void> {
		return this.#write('delete', key === undefined ? [] : [key]).then(() => undefined);
	}

	async #write(op: Op, args: unknown[]): Promise<unknown> {
		await this.#cloud.ready();
		this.#cloud._writable();
		const v = this.#cloud._variable(this.name);
		const isMap = v ? v.value.type === 'map' : op === 'delete' ? args.length === 1 : args.length === 2;
		const key = isMap ? (args[0] as string) : undefined;
		const value = isMap ? args[1] : args[0];
		if (v) {
			const t = target(v, key);
			apply(t.ty, op, undefined, value, false);
		}
		const cmd: Frame = { t: 'write', var: this.name, op };
		if (key !== undefined) cmd.key = key;
		if (value !== undefined) cmd.value = value;
		const r = await this.#cloud._call(cmd);
		return r.value;
	}

	/**
	 * Follows the value: `cb` runs with it now, then on every change anyone
	 * makes (as Scrawlee stored it). A map without `key`: `cb(entries, change)`
	 * with its entries (the first 100, then every key that changes).
	 */
	watch(cb: (value: T, change?: { key: string; value: unknown }) => void, options: ReadOptions = {}): Unsubscribe {
		const cmd: Frame = { t: 'sub', var: this.name };
		if (options.key !== undefined) cmd.key = options.key;
		if (options.user !== undefined) cmd.user = options.user;
		let whole: Record<string, unknown> | null = null;
		let isMap: boolean | null = null;
		return this.#cloud._watch(
			cmd,
			(value) => {
				const v = this.#cloud._config()?.data[this.name];
				isMap = options.key === undefined && (v ? v.value.type === 'map' : !!value && typeof value === 'object' && !Array.isArray(value));
				whole = isMap ? { ...(value as Record<string, unknown>) } : null;
				cb(value as T);
			},
			(key, value) => {
				if (isMap && whole) {
					whole = { ...whole, [key]: value };
					cb(whole as T, { key, value });
				} else cb(value as T);
			}
		);
	}

	/** A map's entries, sorted by key, 100 at most per page (`next`: the key to start after). */
	async entries(options: { after?: string; limit?: number; user?: string } = {}): Promise<{ entries: Entry<unknown>[]; next: string | null }> {
		const r = await this.#cloud._call({ t: 'read', path: this.#path('/entries', options) });
		return { entries: r.entries as Entry<unknown>[], next: (r.next as string | null) ?? null };
	}

	/** A ranked public number (`rank: asc|desc`): the best ones, and where the person is. */
	async ranking(options: { limit?: number } = {}): Promise<{ entries: RankEntry[]; me: { rank: number; value: number } | null }> {
		const r = await this.#cloud._call({ t: 'read', path: this.#path('/ranking', options) });
		return { entries: r.entries as RankEntry[], me: (r.me as { rank: number; value: number } | null) ?? null };
	}

	/** The Svelte store contract (`$value` in a component): the value, kept up to date. */
	subscribe(run: (value: T | undefined) => void): Unsubscribe {
		run(undefined);
		return this.watch((v) => run(v));
	}
}

// ---------------------------------------------------------------- rooms

/** A kind of room: `join()` one with space left, or `join(code)` the one a code names. */
export class RoomKind {
	#cloud: Cloud;
	readonly kind: string;

	constructor(cloud: Cloud, kind: string) {
		this.#cloud = cloud;
		this.kind = kind;
	}

	async join(code?: string): Promise<Room> {
		await this.#cloud.ready();
		this.#cloud._writable();
		const c = this.#cloud._config();
		if (c && !c.rooms[this.kind]) throw new CloudError('unknown_room', `${this.kind} is not a kind of room in scrawlee.yml`);
		const room = new Room(this.#cloud, this.kind, code);
		await room._enter();
		return room;
	}
}

interface Snapshot {
	id: string;
	kind: string;
	code: string | null;
	max_members: number;
	members: Person[];
	me: Person;
	state: Record<string, unknown>;
}

/**
 * People connected to the Scrawl at the same time. Members, typed messages
 * (`send`, `on`) and a shared state (`state`), relayed by Scrawlee.
 *
 * Events: `join` and `leave` (a member), `members` (the list changed),
 * `state` (name, value), `reset` (back after a reconnection: members and
 * state may have changed), `error` (a message was refused), `message`
 * (every message: type, data, from), and each message type declared in
 * `scrawlee.yml` (data, from).
 */
export class Room {
	#cloud: Cloud;
	#events = new Emitter();
	#code: string | undefined;
	#left = false;
	id = '';
	readonly kind: string;
	code: string | null = null;
	maxMembers = 0;
	members: Person[] = [];
	me: Person = { id: '', name: null };
	readonly state: RoomState;

	constructor(cloud: Cloud, kind: string, code: string | undefined) {
		this.#cloud = cloud;
		this.kind = kind;
		this.#code = code;
		this.state = new RoomState(this, cloud);
	}

	/** @internal */
	async _enter() {
		const cmd: Frame = { t: 'join', room: this.kind };
		if (this.#code !== undefined) cmd.code = this.#code;
		const r = await this.#cloud._call(cmd);
		const s = r.room as Snapshot;
		if (this.id) this.#cloud._room(this, false);
		this.id = s.id;
		this.code = s.code;
		this.maxMembers = s.max_members;
		this.members = s.members;
		this.me = s.me;
		this.state._load(s.state);
		this.#cloud._room(this, true);
	}

	/** @internal */
	async _rejoin() {
		if (this.#left) return;
		try {
			await this._enter();
			this.#events.emit('reset');
			this.#events.emit('members', this.members);
		} catch (e) {
			this.#events.emit('error', e);
		}
	}

	/** @internal */
	_error(e: CloudError) {
		this.#events.emit('error', e);
	}

	/** @internal */
	_frame(f: Frame) {
		if (f.t === 'room') {
			const m = f.member as Person;
			if (f.event === 'join') {
				if (!this.members.some((x) => x.id === m.id)) this.members = [...this.members, m];
				this.#events.emit('join', m);
			} else {
				this.members = this.members.filter((x) => x.id !== m.id);
				this.#events.emit('leave', m);
			}
			this.#events.emit('members', this.members);
		} else if (f.t === 'msg') {
			const from = f.from as Person;
			this.#events.emit('message', String(f.type), f.data, from);
			this.#events.emit(`m:${String(f.type)}`, f.data, from);
		} else if (f.t === 'state') {
			this.state._set(String(f.name), f.value);
		}
	}

	/** @internal */
	_emit(event: string, ...args: unknown[]) {
		this.#events.emit(event, ...args);
	}

	/** Sends a message to everyone else in the room, or to one member (`to`: their id). */
	send(type: string, data?: unknown, options: { to?: string } = {}) {
		if (this.#left) throw new CloudError('not_found', 'this room was left');
		const c = this.#cloud._config();
		const m = c?.rooms[this.kind]?.messages[type];
		if (c && !m) throw new CloudError('unknown_message', `${type} is not a message of this room`);
		if (m) {
			const e = check(m.value, data);
			if (e) throw new CloudError('invalid', e);
		}
		const cmd: Frame = { t: 'send', room: this.id, type, data: data ?? null };
		if (options.to !== undefined) cmd.to = options.to;
		void this.#cloud._post(cmd);
	}

	on(event: 'join' | 'leave', cb: (member: Person) => void): () => void;
	on(event: 'members', cb: (members: Person[]) => void): () => void;
	on(event: 'state', cb: (name: string, value: unknown) => void): () => void;
	on(event: 'reset', cb: () => void): () => void;
	on(event: 'error', cb: (error: CloudError) => void): () => void;
	on(event: 'message', cb: (type: string, data: unknown, from: Person) => void): () => void;
	on(type: string, cb: (data: unknown, from: Person) => void): () => void;
	on(event: string, cb: Listener): () => void {
		const own = ['join', 'leave', 'members', 'state', 'reset', 'error', 'message'];
		return this.#events.on(own.includes(event) ? event : `m:${event}`, cb);
	}

	leave() {
		if (this.#left) return;
		this.#left = true;
		this.#cloud._room(this, false);
		void this.#cloud._post({ t: 'leave', room: this.id });
	}
}


/** A room's shared state, with the rules `scrawlee.yml` declares for it. */
export class RoomState {
	#room: Room;
	#cloud: Cloud;
	#values: Record<string, unknown> = {};
	#watchers = new Map<string, Set<(v: unknown) => void>>();

	constructor(room: Room, cloud: Cloud) {
		this.#room = room;
		this.#cloud = cloud;
	}

	/** @internal */
	_load(values: Record<string, unknown>) {
		this.#values = { ...values };
		for (const [name, set] of this.#watchers) for (const cb of set) cb(this.#values[name]);
	}

	/** @internal */
	_set(name: string, value: unknown) {
		this.#values = { ...this.#values, [name]: value };
		for (const cb of this.#watchers.get(name) ?? []) cb(value);
		this.#room._emit('state', name, value);
	}

	get(name: string): unknown {
		return this.#values[name];
	}

	all(): Record<string, unknown> {
		return { ...this.#values };
	}

	#write(name: string, op: Op, value?: unknown): Promise<unknown> {
		const ty = this.#cloud._config()?.rooms[this.#room.kind]?.state[name];
		if (this.#cloud._config() && !ty) return Promise.reject(new CloudError('unknown_variable', `${name} is not in this room's state`));
		try {
			if (ty) apply(ty, op, undefined, value, false);
		} catch (e) {
			return Promise.reject(e);
		}
		const cmd: Frame = { t: 'state', room: this.#room.id, name, op };
		if (value !== undefined) cmd.value = value;
		return this.#cloud._call(cmd).then((r) => r.value);
	}

	set(name: string, value: unknown) {
		return this.#write(name, 'set', value);
	}
	add(name: string, n: number) {
		return this.#write(name, 'add', n) as Promise<number>;
	}
	delete(name: string) {
		return this.#write(name, 'delete').then(() => undefined);
	}

	/** Follows one entry: `cb` runs with it now and on every change. */
	watch(name: string, cb: (value: unknown) => void): () => void {
		let set = this.#watchers.get(name);
		if (!set) this.#watchers.set(name, (set = new Set()));
		set.add(cb);
		cb(this.#values[name]);
		return () => set.delete(cb);
	}
}
