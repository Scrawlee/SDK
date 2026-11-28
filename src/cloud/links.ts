// How the package reaches Scrawlee. Every link speaks the frames of
// Scrawlee's cloud socket (`api/AGENTS.md` § Cloud data): commands with an
// `id` are answered by `{t: 'ok', id, ...}` or `{t: 'error', id, error}`,
// and events (`change`, `room`, `msg`, `state`, `status`, `grant`,
// `erased`) come as they happen.

import type { Access, Config, Mode, Person } from './types.ts';

export interface Hello {
	inside: boolean;
	signed_in: boolean;
	user: Person | null;
	access: Access | null;
	config: Config | null;
}

export type Frame = { t: string; [k: string]: unknown };

export interface Link {
	readonly mode: Mode;
	/** Connects; resolves with who is here, rejects when nobody answers. */
	start(): Promise<Hello>;
	send(cmd: Frame): void;
	/** Every frame that comes back. */
	onFrame: (f: Frame) => void;
	close(): void;
}

const MARK = 'cloud';

/**
 * On the Scrawl's Scrawlee page: the page holds the session and the socket,
 * and relays (`postMessage`). Only the parent window at the site's origin
 * is listened to, and only it is written to.
 */
export class BridgeLink implements Link {
	readonly mode = 'scrawlee';
	onFrame: (f: Frame) => void = () => {};
	#site: string;
	#wait: number;

	constructor(site: string, wait: number) {
		this.#site = site;
		this.#wait = wait;
	}

	#listen = (e: MessageEvent) => {
		if (e.source !== window.parent || e.origin !== this.#site) return;
		const d = e.data as (Frame & { scrawlee?: unknown }) | null;
		if (!d || typeof d !== 'object' || d.scrawlee !== MARK || typeof d.t !== 'string') return;
		const { scrawlee: _, ...frame } = d;
		this.onFrame(frame as Frame);
	};

	start(): Promise<Hello> {
		window.addEventListener('message', this.#listen);
		return new Promise((resolve, reject) => {
			const before = this.onFrame;
			let done = false;
			// The page may start listening a moment after the app: ask again.
			const hello = () => this.send({ t: 'hello' });
			const timer = setInterval(hello, 250);
			const stop = setTimeout(() => {
				clearInterval(timer);
				if (done) return;
				done = true;
				this.onFrame = before;
				window.removeEventListener('message', this.#listen);
				reject(new Error('no answer from Scrawlee'));
			}, this.#wait);
			this.onFrame = (f) => {
				if (f.t !== 'hello' || done) return before(f);
				done = true;
				clearInterval(timer);
				clearTimeout(stop);
				this.onFrame = before;
				resolve(f as unknown as Hello);
			};
			hello();
		});
	}

	send(cmd: Frame) {
		window.parent.postMessage({ ...cmd, scrawlee: MARK }, this.#site);
	}

	close() {
		window.removeEventListener('message', this.#listen);
	}
}

/**
 * Opened at its own address, outside Scrawlee: reads only, straight from
 * Scrawlee (Scrawlee lets the Scrawl's own address read its shared and
 * public values, with no session).
 */
export class RemoteLink implements Link {
	readonly mode = 'outside';
	onFrame: (f: Frame) => void = () => {};
	#api: string;
	#ws: WebSocket | null = null;
	#queue: string[] = [];
	#retry = 0;
	#closed = false;
	#online = false;

	constructor(site: string, scrawl: string) {
		this.#api = `${site}/api/v1/cloud/${encodeURIComponent(scrawl)}`;
	}

	async start(): Promise<Hello> {
		let config: Config | null = null;
		try {
			const r = await fetch(this.#api, { credentials: 'omit' });
			if (r.ok) config = ((await r.json()) as { config: Config }).config;
		} catch {
			// No cloud data for this Scrawl, or Scrawlee unreachable.
		}
		return { inside: false, signed_in: false, user: null, access: null, config };
	}

	send(cmd: Frame) {
		if (cmd.t === 'read') return void this.#read(cmd.id as number, String(cmd.path));
		const text = JSON.stringify(cmd);
		if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(text);
		else {
			this.#queue.push(text);
			this.#connect();
		}
	}

	async #read(id: number, path: string) {
		try {
			const r = await fetch(`${this.#api}/${path}`, { credentials: 'omit' });
			const body = (await r.json()) as Record<string, unknown>;
			if (r.ok) this.onFrame({ ...body, t: 'ok', id });
			else this.onFrame({ t: 'error', id, error: { ...(body.error as object), retry_after: Number(r.headers.get('retry-after')) || undefined } });
		} catch {
			this.onFrame({ t: 'error', id, error: { code: 'unavailable', message: 'Scrawlee could not be reached.' } });
		}
	}

	#connect() {
		if (this.#ws || this.#closed) return;
		const ws = new WebSocket(`${this.#api.replace(/^http/, 'ws')}/ws`);
		this.#ws = ws;
		ws.onopen = () => {
			this.#retry = 0;
			this.#online = true;
			for (const t of this.#queue.splice(0)) ws.send(t);
			this.onFrame({ t: 'status', status: 'online' });
		};
		ws.onmessage = (e) => {
			try {
				this.onFrame(JSON.parse(String(e.data)) as Frame);
			} catch {
				// Not a frame.
			}
		};
		ws.onclose = () => {
			if (this.#ws !== ws) return;
			this.#ws = null;
			if (this.#online) this.onFrame({ t: 'status', status: 'offline' });
			this.#online = false;
			if (this.#closed) return;
			const wait = Math.min(30_000, 1000 * 2 ** this.#retry++) * (0.5 + Math.random() / 2);
			setTimeout(() => this.#connect(), wait);
		};
	}

	close() {
		this.#closed = true;
		this.#ws?.close();
	}
}
