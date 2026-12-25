// The `page` object: the Scrawl's page on Scrawlee, driven by the Scrawl.
// Nothing runs when the package is imported; the first call connects.
//
// Frames go through `postMessage`, marked `{scrawlee: 'page'}`, to and from
// the parent window at Scrawlee's origin only:
// - `hello {session}` until the page answers `hello {state}`;
// - `set {theme, layout, blocks, buttons, hud, title}`: what changed, each
//   key replacing what the page had (`null`: Scrawlee's own). Images are
//   numbers, and come once, in `images`: `[number, Blob]`;
// - `fullscreen {id, hud}`, `exit {id}`, `share {id, text}`,
//   `comments {id}`, `like {id}`, `toast {id, text}`: answered by `ok {id}`
//   or `error {id, error}`;
// - from the page: `state {state}`, `press {id}`, `problems {list}`.

import { BRIDGE_WAIT, SITE, withoutEndSlashes } from '../site.ts';
import type { Block, Button, Hud, HudItem, Layout, PageImage, PageState, Part, Row, Theme } from './types.ts';

export interface PageOptions {
	/** Scrawlee's address (for tests and test servers). */
	site?: string;
}

/** Why Scrawlee refused something: `not_allowed` (it takes a click in the Scrawl first), `busy` (too often), `unavailable` (not on Scrawlee). */
export class PageError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'PageError';
		this.code = code;
	}
}

type Json = Record<string, unknown>;
type Pending = { resolve: () => void; reject: (e: PageError) => void };
const KEYS = ['theme', 'layout', 'blocks', 'buttons', 'hud', 'title'] as const;
type Key = (typeof KEYS)[number];

const warn = (text: string) => console.warn(`[scrawlee] page: ${text}`);

/** Any CSS color as `#rrggbb` (what the page takes); as it is when it is none. */
function hex(color: string): string {
	const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	if (!c || !CSS.supports('color', color)) return color;
	c.fillStyle = color;
	c.fillRect(0, 0, 1, 1);
	return `#${[...c.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export class Page {
	#site = SITE;
	#starting: Promise<PageState> | null = null;
	#inside = false;
	#state: PageState = { inside: false, fullscreen: false, hud: 'scrawlee', device: 'desktop' };
	#want: { [K in Key]?: unknown } = {};
	#blocks = new Map<string, Block>();
	#dirty = new Set<Key>();
	#timer: ReturnType<typeof setTimeout> | null = null;
	#sending: Promise<void> = Promise.resolve();
	#press = new Map<Key, Map<string, () => void>>();
	#on = new Map<string, Set<(v: never) => void>>();
	#pending = new Map<number, Pending>();
	#next = 1;
	#images = new Map<string, Promise<Blob | null>>();
	#numbers = new WeakMap<Blob, number>();
	#unsent: [number, Blob][] = [];
	#nextImage = 1;

	/** Changes how the package connects. Call it before anything else. */
	configure(options: PageOptions) {
		if (this.#starting) throw new Error('page.configure() must come before the first call');
		if (options.site) this.#site = withoutEndSlashes(options.site);
	}

	/** Connects, and says how the Scrawl is shown. Every other call does it too. */
	ready(): Promise<PageState> {
		this.#starting ??= this.#start();
		return this.#starting;
	}

	/** How the Scrawl is shown now. */
	get state(): PageState {
		return this.#state;
	}

	/**
	 * - `change`: full screen opened or closed, the bar changed (`state`);
	 * - `press`: a button or row of the Scrawl was pressed on the page (its id).
	 */
	on(event: 'change', cb: (state: PageState) => void): () => void;
	on(event: 'press', cb: (id: string) => void): () => void;
	on(event: string, cb: (v: never) => void): () => void {
		void this.ready();
		let set = this.#on.get(event);
		if (!set) this.#on.set(event, (set = new Set()));
		set.add(cb);
		return () => set.delete(cb);
	}

	/** The whole page's colors and background. `null` goes back to Scrawlee's. */
	theme(theme: Theme | null) {
		this.#set('theme', theme && { ...theme });
	}

	/** Where things go and how much room the Scrawl gets. `null` goes back to Scrawlee's. */
	layout(layout: Layout | null) {
		this.#set('layout', layout && { ...layout });
	}

	/** Shows a block of the Scrawl's on the page, or replaces the one with this id. `null` removes it. */
	block(id: string, block: Block | null) {
		if (block) this.#blocks.set(id, block);
		else this.#blocks.delete(id);
		this.#set('blocks', [...this.#blocks]);
	}

	/** The Scrawl's buttons, right under it. `null` removes them. */
	buttons(buttons: Button[] | null) {
		this.#set('buttons', buttons && [...buttons]);
	}

	/** The bar shown full screen: the Scrawl's own, `false` for none, `null` for Scrawlee's. */
	hud(hud: Hud | false | null) {
		this.#set('hud', hud && { ...hud });
	}

	/** A few words before the page's name in the browser tab ("Your turn"). `null` removes them. */
	title(text: string | null) {
		this.#set('title', text);
	}

	/** Everything back to Scrawlee's page. */
	reset() {
		this.#blocks.clear();
		for (const k of KEYS) this.#set(k, null);
	}

	/**
	 * Full screen, from a click or a key press in the Scrawl (browsers refuse
	 * it otherwise). `hud: false` hides the bar this time.
	 */
	async fullscreen(options: { hud?: boolean } = {}): Promise<void> {
		await this.ready();
		if (this.#inside) {
			await this.#flush();
			return this.#call({ t: 'fullscreen', hud: options.hud !== false });
		}
		try {
			await document.documentElement.requestFullscreen();
		} catch (e) {
			throw new PageError('not_allowed', String((e as Error)?.message ?? e));
		}
	}

	async exitFullscreen(): Promise<void> {
		await this.ready();
		if (this.#inside) return this.#call({ t: 'exit' });
		if (document.fullscreenElement) await document.exitFullscreen();
	}

	/** Opens Scrawlee's share window, with a text ready to send. Takes a click in the Scrawl. */
	share(options: { text?: string } = {}): Promise<void> {
		return this.#ask({ t: 'share', text: options.text ?? '' });
	}

	/** Shows the comments. Takes a click in the Scrawl. */
	openComments(): Promise<void> {
		return this.#ask({ t: 'comments' });
	}

	/** Suggests a like, at a good moment. Shown once per visit, and never to someone who already liked. */
	suggestLike(): Promise<void> {
		return this.#ask({ t: 'like' });
	}

	/** A short message at the bottom of the page. */
	toast(text: string): Promise<void> {
		return this.#ask({ t: 'toast', text });
	}

	// ------------------------------------------------------------ inside

	async #start(): Promise<PageState> {
		if (typeof window === 'undefined') return this.#state;
		if (window.parent !== window) {
			window.addEventListener('message', this.#listen);
			const session = Math.random().toString(36).slice(2);
			const hello = () => window.parent.postMessage({ scrawlee: 'page', t: 'hello', session }, this.#site);
			const answered = new Promise<void>((resolve) => (this.#greeted = resolve));
			hello();
			// The page may start listening a moment after the Scrawl: ask again,
			// less often once nobody seems to be there.
			let waited = 0;
			const again = () => {
				if (this.#inside || waited > 60_000) return;
				const wait = waited < BRIDGE_WAIT ? 250 : 2000;
				waited += wait;
				setTimeout(() => {
					if (!this.#inside) hello();
					again();
				}, wait);
			};
			again();
			await Promise.race([answered, new Promise((r) => setTimeout(r, BRIDGE_WAIT))]);
		}
		if (!this.#inside) {
			document.addEventListener('fullscreenchange', () => {
				if (!this.#inside) this.#update({ ...this.#state, fullscreen: !!document.fullscreenElement });
			});
		}
		return this.#state;
	}

	#greeted: () => void = () => {};

	#listen = (e: MessageEvent) => {
		if (e.source !== window.parent || e.origin !== this.#site) return;
		const d = e.data as (Json & { scrawlee?: unknown; t?: unknown }) | null;
		if (!d || typeof d !== 'object' || d.scrawlee !== 'page') return;
		if (d.t === 'hello') {
			if (this.#inside) return;
			this.#inside = true;
			this.#update(d.state as PageState);
			this.#greeted();
			if (this.#dirty.size) this.#later();
		} else if (d.t === 'state') this.#update(d.state as PageState);
		else if (d.t === 'press') this.#pressed(String(d.id));
		else if (d.t === 'problems') for (const p of d.list as unknown[]) warn(String(p));
		else if (d.t === 'ok' || d.t === 'error') {
			const p = this.#pending.get(d.id as number);
			this.#pending.delete(d.id as number);
			const err = (d.error ?? {}) as { code?: unknown; message?: unknown };
			if (d.t === 'ok') p?.resolve();
			else p?.reject(new PageError(String(err.code ?? 'unavailable'), String(err.message ?? 'refused')));
		}
	};

	#update(s: PageState) {
		this.#state = s;
		this.#emit('change', s);
	}

	#emit(event: string, v: unknown) {
		for (const cb of [...(this.#on.get(event) ?? [])]) {
			try {
				(cb as (v: unknown) => void)(v);
			} catch (e) {
				console.error(e);
			}
		}
	}

	#pressed(id: string) {
		for (const handlers of this.#press.values()) {
			const cb = handlers.get(id);
			if (!cb) continue;
			try {
				cb();
			} catch (e) {
				console.error(e);
			}
			break;
		}
		this.#emit('press', id);
	}

	#set(key: Key, value: unknown) {
		void this.ready();
		this.#want[key] = value;
		this.#dirty.add(key);
		if (this.#inside) this.#later();
	}

	/** Changes made together go together, at most about 15 times a second. */
	#later() {
		this.#timer ??= setTimeout(() => void this.#flush(), 60);
	}

	#flush(): Promise<void> {
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = null;
		// One after the other: images take time, and the last change must win.
		this.#sending = this.#sending.then(async () => {
			const keys = [...this.#dirty];
			this.#dirty.clear();
			if (!keys.length) return;
			const msg: Json = { scrawlee: 'page', t: 'set' };
			for (const k of keys) msg[k] = await this.#wire(k, this.#want[k]);
			if (this.#unsent.length) msg.images = this.#unsent.splice(0);
			window.parent.postMessage(msg, this.#site);
		}).catch((e) => warn(String((e as Error)?.message ?? e)));
		return this.#sending;
	}

	/** As the page takes it: colors in hexadecimal, images as numbers, functions kept here. */
	async #wire(key: Key, value: unknown): Promise<unknown> {
		const handlers = new Map<string, () => void>();
		this.#press.set(key, handlers);
		if (value === null || value === undefined) return null;
		let made = 0;
		const press = <T extends { id?: string; onPress?: () => void }>(b: T): Omit<T, 'onPress'> => {
			const { onPress, ...rest } = b;
			if (onPress) {
				rest.id ??= `${key}:${made++}`;
				handlers.set(rest.id, onPress);
			}
			return rest;
		};
		const button = <T extends Button>(b: T) => press({ ...b, id: b.id ?? `${key}:${made++}` });
		const row = async (r: Row) => ({ ...press(r), image: await this.#image(r.image) });
		const part = async (p: Part): Promise<unknown> => {
			if (p.type === 'button') return button(p);
			if (p.type === 'list' || p.type === 'grid') return { ...p, items: await Promise.all(p.items.map(row)) };
			if (p.type === 'image') return { ...p, image: await this.#image(p.image) };
			return p;
		};
		if (key === 'theme') {
			const t = value as Theme;
			const out: Json = { image: await this.#image(t.image) };
			for (const k of ['background', 'text', 'surface', 'accent'] as const) if (t[k]) out[k] = hex(t[k]);
			return out;
		}
		if (key === 'blocks') {
			return Promise.all(
				(value as [string, Block][]).map(async ([id, b]) => {
					const content: Part[] = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : Array.isArray(b.content) ? b.content : [b.content];
					return { id, title: b.title, place: b.place, content: await Promise.all(content.map(part)) };
				})
			);
		}
		if (key === 'buttons') return (value as Button[]).map(button);
		if (key === 'hud' && value) {
			const h = value as Hud;
			const items = (l?: HudItem[]) => (l ?? []).map((i) => (i.type === 'button' ? button(i) : i));
			return {
				...h,
				background: h.background && h.background !== 'none' ? hex(h.background) : h.background,
				text: h.text && hex(h.text),
				left: items(h.left),
				center: items(h.center),
				right: items(h.right)
			};
		}
		return value;
	}

	async #image(image?: PageImage): Promise<number | undefined> {
		const blob = image && (image instanceof Blob ? image : await this.#load(image));
		if (!blob) return undefined;
		let n = this.#numbers.get(blob);
		if (!n) {
			this.#numbers.set(blob, (n = this.#nextImage++));
			this.#unsent.push([n, blob]);
		}
		return n;
	}

	#load(image: string | URL): Promise<Blob | null> {
		const url = new URL(image, document.baseURI).href;
		let load = this.#images.get(url);
		if (!load) {
			load = fetch(url)
				.then((r) => {
					if (!r.ok) throw new Error(`${r.status}`);
					return r.blob();
				})
				.catch((e) => {
					warn(`cannot load the image ${url} (${(e as Error)?.message ?? e})`);
					this.#images.delete(url);
					return null;
				});
			this.#images.set(url, load);
		}
		return load;
	}

	async #ask(cmd: Json): Promise<void> {
		await this.ready();
		if (!this.#inside) throw new PageError('unavailable', 'This works on the Scrawl’s page on Scrawlee.');
		return this.#call(cmd);
	}

	#call(cmd: Json): Promise<void> {
		const id = this.#next++;
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			window.parent.postMessage({ ...cmd, id, scrawlee: 'page' }, this.#site);
		});
	}
}
