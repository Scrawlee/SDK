// `scrawlee.yml` for the local mode: the YAML Scrawlee reads (block and
// flow collections, plain and quoted scalars, comments; no anchors, tags,
// block scalars or second document), then the same checks as Scrawlee
// (`api` src/cloud/config.rs) with the same messages. On Scrawlee the file
// is read when the Scrawl is published, never by this package.

import { check } from './rules.ts';
import type { Config, Per, Rate, RoomKind, Ty, Variable, Write } from './types.ts';

export type Node =
	| { kind: 'scalar'; text: string; quoted: boolean; line: number }
	| { kind: 'seq'; items: Node[]; line: number }
	| { kind: 'map'; entries: [string, number, Node][]; line: number };

export class YamlError extends Error {
	readonly line: number;
	constructor(line: number, message: string) {
		super(message);
		this.line = line;
	}
}

interface Line {
	n: number;
	indent: number;
	text: string;
}

/** Removes a comment: `#` at the start or after a space, outside quotes. */
function stripComment(s: string): string {
	let q: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) {
			if (c === '\\' && q === '"') i++;
			else if (c === q) {
				if (q === "'" && s[i + 1] === "'") i++;
				else q = null;
			}
		} else if (c === '"' || c === "'") {
			const prev = s[i - 1];
			if (i === 0 || prev === ' ' || prev === '[' || prev === '{' || prev === ',' || prev === ':') q = c;
		} else if (c === '#' && (i === 0 || s[i - 1] === ' ' || s[i - 1] === '\t')) {
			return s.slice(0, i);
		}
	}
	return s;
}

function lines(src: string): Line[] {
	const out: Line[] = [];
	let started = false;
	src.replace(/^﻿/, '')
		.split(/\r?\n/)
		.forEach((raw, i) => {
			const n = i + 1;
			const text = stripComment(raw).replace(/\s+$/, '');
			if (!text.trim()) return;
			const indent = text.length - text.trimStart().length;
			if (text.slice(0, indent).includes('\t')) throw new YamlError(n, 'tabs cannot indent YAML: use spaces');
			if (text === '---') {
				if (started) throw new YamlError(n, 'only one document is allowed');
				return;
			}
			if (text === '...') return;
			if (/^%/.test(text)) throw new YamlError(n, 'directives are not supported');
			started = true;
			out.push({ n, indent, text: text.slice(indent) });
		});
	return out;
}

function unquote(s: string, line: number): string {
	if (s[0] === "'") return s.slice(1, -1).replace(/''/g, "'");
	let out = '';
	for (let i = 1; i < s.length - 1; i++) {
		const c = s[i];
		if (c !== '\\') {
			out += c;
			continue;
		}
		const e = s[++i];
		const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', ' ': ' ' };
		if (e && e in map) out += map[e];
		else if (e === 'u' || e === 'x' || e === 'U') {
			const len = e === 'x' ? 2 : e === 'u' ? 4 : 8;
			const hex = s.slice(i + 1, i + 1 + len);
			if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new YamlError(line, 'bad escape in a quoted text');
			out += String.fromCodePoint(parseInt(hex, 16));
			i += len;
		} else throw new YamlError(line, `unknown escape \\${e ?? ''}`);
	}
	return out;
}

function scalar(raw: string, line: number): Node {
	const t = raw.trim();
	if (t.startsWith('&') || t.startsWith('*')) throw new YamlError(line, 'anchors and aliases are not supported');
	if (t.startsWith('!')) throw new YamlError(line, 'tags are not supported');
	if (t === '|' || t === '>' || /^[|>][-+0-9]*$/.test(t)) throw new YamlError(line, 'block texts (| or >) are not supported: write the text on one line');
	if ((t[0] === '"' || t[0] === "'") && t.length >= 2 && t.at(-1) === t[0]) return { kind: 'scalar', text: unquote(t, line), quoted: true, line };
	if (t[0] === '"' || t[0] === "'") throw new YamlError(line, 'a quoted text is not closed');
	return { kind: 'scalar', text: t === '~' || t === 'null' || t === 'Null' || t === 'NULL' ? '' : t, quoted: false, line };
}

/** A flow collection (`{...}` or `[...]`), possibly spread over lines. */
class Flow {
	i = 0;
	readonly s: string;
	readonly line: number;
	constructor(s: string, line: number) {
		this.s = s;
		this.line = line;
	}

	ws() {
		while (this.i < this.s.length && /\s/.test(this.s[this.i]!)) this.i++;
	}

	value(): Node {
		this.ws();
		const c = this.s[this.i];
		if (c === '{') return this.map();
		if (c === '[') return this.seq();
		return this.plain(false);
	}

	plain(key: boolean): Node {
		this.ws();
		const c = this.s[this.i];
		if (c === '"' || c === "'") {
			let j = this.i + 1;
			for (; j < this.s.length; j++) {
				if (c === '"' && this.s[j] === '\\') j++;
				else if (this.s[j] === c) {
					if (c === "'" && this.s[j + 1] === "'") j++;
					else break;
				}
			}
			const raw = this.s.slice(this.i, j + 1);
			this.i = j + 1;
			return scalar(raw, this.line);
		}
		let j = this.i;
		for (; j < this.s.length; j++) {
			const d = this.s[j];
			if (d === ',' || d === ']' || d === '}' || d === '[' || d === '{') break;
			if (key && d === ':' && /\s|,|\}/.test(this.s[j + 1] ?? ' ')) break;
		}
		const raw = this.s.slice(this.i, j);
		this.i = j;
		return scalar(raw, this.line);
	}

	map(): Node {
		this.i++;
		const entries: [string, number, Node][] = [];
		for (;;) {
			this.ws();
			if (this.s[this.i] === '}') {
				this.i++;
				return { kind: 'map', entries, line: this.line };
			}
			const k = this.plain(true);
			if (k.kind !== 'scalar' || !k.text) throw new YamlError(this.line, 'a key is missing');
			this.ws();
			let v: Node = { kind: 'scalar', text: '', quoted: false, line: this.line };
			if (this.s[this.i] === ':') {
				this.i++;
				this.ws();
				if (this.s[this.i] !== ',' && this.s[this.i] !== '}') v = this.value();
			}
			if (entries.some((e) => e[0] === k.text)) throw new YamlError(this.line, `duplicate key ${k.text}`);
			entries.push([k.text, this.line, v]);
			this.ws();
			if (this.s[this.i] === ',') this.i++;
			else if (this.s[this.i] !== '}') throw new YamlError(this.line, 'expected , or } in a { } mapping');
		}
	}

	seq(): Node {
		this.i++;
		const items: Node[] = [];
		for (;;) {
			this.ws();
			if (this.s[this.i] === ']') {
				this.i++;
				return { kind: 'seq', items, line: this.line };
			}
			items.push(this.value());
			this.ws();
			if (this.s[this.i] === ',') this.i++;
			else if (this.s[this.i] !== ']') throw new YamlError(this.line, 'expected , or ] in a [ ] list');
		}
	}
}

function balanced(s: string): boolean {
	let depth = 0;
	let q: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) {
			if (c === '\\' && q === '"') i++;
			else if (c === q) q = null;
		} else if (c === '"' || c === "'") q = c;
		else if (c === '{' || c === '[') depth++;
		else if (c === '}' || c === ']') depth--;
	}
	return depth <= 0;
}

/** Where the `key:` of a mapping line ends, or -1. */
function keyEnd(text: string): number {
	if (text[0] === '"' || text[0] === "'") {
		const q = text[0];
		let j = 1;
		for (; j < text.length; j++) {
			if (q === '"' && text[j] === '\\') j++;
			else if (text[j] === q) break;
		}
		return text[j + 1] === ':' && (j + 2 === text.length || text[j + 2] === ' ') ? j + 1 : -1;
	}
	for (let j = 0; j < text.length; j++) {
		if (text[j] === ':' && (j + 1 === text.length || text[j + 1] === ' ')) return j;
		if (text[j] === '{' || text[j] === '[') return -1;
	}
	return -1;
}

class Block {
	i = 0;
	readonly ls: Line[];
	constructor(ls: Line[]) {
		this.ls = ls;
	}

	/** An inline value that may continue on the next lines (flow). */
	inline(rest: string, line: number, parent: number): Node {
		const t = rest.trim();
		if (t[0] === '{' || t[0] === '[') {
			let s = t;
			while (!balanced(s) && this.i < this.ls.length) s += ' ' + this.ls[this.i++]!.text;
			const f = new Flow(s, line);
			const v = f.value();
			f.ws();
			if (f.i < s.length) throw new YamlError(line, 'unexpected text after a { } or [ ] value');
			return v;
		}
		if (/^[|>][-+0-9]*$/.test(t)) throw new YamlError(line, 'block texts (| or >) are not supported: write the text on one line');
		// A plain scalar may continue on more indented lines.
		let s = t;
		while (this.i < this.ls.length && this.ls[this.i]!.indent > parent && keyEnd(this.ls[this.i]!.text) < 0 && !this.ls[this.i]!.text.startsWith('- ') && t[0] !== '"' && t[0] !== "'") {
			s += ' ' + this.ls[this.i++]!.text;
		}
		return scalar(s, line);
	}

	/** The value after `key:` or `-`: inline, or the block below. */
	after(rest: string, line: number, parent: number): Node {
		if (rest.trim()) return this.inline(rest, line, parent);
		const next = this.ls[this.i];
		if (next && (next.indent > parent || (next.indent === parent && next.text.startsWith('- ')))) return this.node(next.indent);
		return { kind: 'scalar', text: '', quoted: false, line };
	}

	node(indent: number): Node {
		const first = this.ls[this.i]!;
		if (first.text === '-' || first.text.startsWith('- ')) return this.seq(indent);
		if (keyEnd(first.text) >= 0) return this.map(indent);
		this.i++;
		return this.inline(first.text, first.n, indent);
	}

	seq(indent: number): Node {
		const items: Node[] = [];
		const line = this.ls[this.i]!.n;
		while (this.i < this.ls.length) {
			const l = this.ls[this.i]!;
			if (l.indent !== indent || !(l.text === '-' || l.text.startsWith('- '))) break;
			this.i++;
			const rest = l.text.slice(1);
			const inner = rest.length - rest.trimStart().length;
			const body = rest.trimStart();
			if (body && keyEnd(body) >= 0) {
				// `- key: value` starts a mapping at the key's column.
				const col = indent + 1 + inner;
				this.ls.splice(this.i, 0, { n: l.n, indent: col, text: body });
				items.push(this.map(col));
			} else items.push(this.after(body, l.n, indent));
		}
		return { kind: 'seq', items, line };
	}

	map(indent: number): Node {
		const entries: [string, number, Node][] = [];
		const line = this.ls[this.i]!.n;
		while (this.i < this.ls.length) {
			const l = this.ls[this.i]!;
			if (l.indent < indent) break;
			if (l.indent > indent) throw new YamlError(l.n, 'unexpected indentation');
			const end = keyEnd(l.text);
			if (end < 0) {
				if (l.text.startsWith('- ')) break;
				throw new YamlError(l.n, 'expected key: value');
			}
			const rawKey = l.text.slice(0, end).trim();
			const key = rawKey[0] === '"' || rawKey[0] === "'" ? unquote(rawKey, l.n) : rawKey;
			if (key.startsWith('&') || key.startsWith('*') || key.startsWith('!')) throw new YamlError(l.n, 'anchors, aliases and tags are not supported');
			if (key === '<<') throw new YamlError(l.n, 'merge keys (<<) are not supported');
			if (entries.some((e) => e[0] === key)) throw new YamlError(l.n, `duplicate key ${key}`);
			this.i++;
			entries.push([key, l.n, this.after(l.text.slice(end + 1), l.n, indent)]);
		}
		return { kind: 'map', entries, line };
	}
}

/** Reads a YAML document (`null` when empty). */
export function parseYaml(src: string): Node | null {
	const ls = lines(src);
	if (!ls.length) return null;
	const b = new Block(ls);
	const root = b.node(ls[0]!.indent);
	if (b.i < ls.length) throw new YamlError(ls[b.i]!.n, 'unexpected indentation');
	return root;
}

// ------------------------------------------------------------- the config

export interface Problem {
	line: number;
	path: string;
	message: string;
}

export const problemText = (p: Problem) => `scrawlee.yml, line ${p.line}: ${p.path ? `${p.path}: ` : ''}${p.message}`;

const BUILT_IN = ['int', 'number', 'bool', 'string', 'enum', 'object', 'list', 'map'];
const SAFE_INT = 2 ** 53 - 1;
const LIMITS = { variables: 64, room_kinds: 16, messages: 32, fields: 64, enum_values: 256, members: 64, entries: 1_000_000, items: 10_000, length: 10_000 };

const validName = (n: string) => /^[a-z][a-z0-9_]{0,31}$/.test(n);
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);
const kindOf = (n: Node) => (n.kind === 'map' ? 'a mapping' : n.kind === 'seq' ? 'a list' : 'a value');
type Entries = [string, number, Node][];
const get = (e: Entries, k: string) => e.find((x) => x[0] === k)?.[2];

class Reader {
	problems: Problem[] = [];
	types = new Map<string, Node>();
	resolved = new Map<string, Ty | null>();
	resolving: string[] = [];

	bad(line: number, path: string, message: string) {
		if (this.problems.length < 20) this.problems.push({ line, path, message });
	}
	map(n: Node, path: string): Entries | null {
		if (n.kind === 'map') return n.entries;
		this.bad(n.line, path, `expected a mapping (key: value), found ${kindOf(n)}`);
		return null;
	}
	known(e: Entries, path: string, allowed: string[]) {
		for (const [k, line] of e) if (!allowed.includes(k)) this.bad(line, path, `unknown key ${k} (expected ${[...allowed].sort().join(', ')})`);
	}
	scalar(n: Node, path: string, what: string): { text: string; quoted: boolean } | null {
		if (n.kind === 'scalar') return n;
		this.bad(n.line, path, `expected ${what}, found ${kindOf(n)}`);
		return null;
	}
	text(n: Node, path: string) {
		return this.scalar(n, path, 'a text')?.text ?? null;
	}
	choice(n: Node, path: string, options: string[]): string | null {
		const s = this.scalar(n, path, 'a value');
		if (!s) return null;
		if (options.includes(s.text)) return s.text;
		this.bad(n.line, path, `${JSON.stringify(s.text)} is not one of ${options.join(', ')}`);
		return null;
	}
	int(n: Node, path: string): number | null {
		const s = this.scalar(n, path, 'a whole number');
		if (!s) return null;
		const v = Number(s.text);
		if (s.quoted || !/^[-+]?\d+$/.test(s.text) || Math.abs(v) > SAFE_INT) {
			this.bad(n.line, path, `${JSON.stringify(s.text)} is not a whole number`);
			return null;
		}
		return v;
	}
	uint(n: Node, path: string, min: number, max: number): number | null {
		const v = this.int(n, path);
		if (v === null) return null;
		if (v < min || v > max) {
			this.bad(n.line, path, `${v} is outside ${min} to ${max}`);
			return null;
		}
		return v;
	}
	number(n: Node, path: string): number | null {
		const s = this.scalar(n, path, 'a number');
		if (!s) return null;
		const v = Number(s.text);
		if (s.quoted || !/^[-+0-9.eE]+$/.test(s.text) || !/\d/.test(s.text) || !Number.isFinite(v)) {
			this.bad(n.line, path, `${JSON.stringify(s.text)} is not a number`);
			return null;
		}
		return v;
	}
	boolean(n: Node, path: string): boolean | null {
		const s = this.scalar(n, path, 'true or false');
		if (!s) return null;
		if (!s.quoted && /^(true|True|TRUE)$/.test(s.text)) return true;
		if (!s.quoted && /^(false|False|FALSE)$/.test(s.text)) return false;
		this.bad(n.line, path, `${JSON.stringify(s.text)} is not true or false`);
		return null;
	}
	rate(n: Node, path: string): Rate | null {
		const s = this.scalar(n, path, 'a rate such as 10/min');
		if (!s) return null;
		const m = /^\s*(\d+)\s*\/\s*(s|min|hour|day)\s*$/.exec(s.text);
		const count = m ? Number(m[1]) : 0;
		if (!m || count < 1 || count > 10_000) {
			this.bad(n.line, path, `${JSON.stringify(s.text)} is not a rate (a number from 1 to 10000, then /s, /min, /hour or /day, such as 30/min)`);
			return null;
		}
		return { count, per: m[2] as Per };
	}
	name(name: string, line: number, path: string): boolean {
		if (validName(name)) return true;
		this.bad(line, path, `${JSON.stringify(name)} is not a valid name (1 to 32 lowercase letters, digits or _, starting with a letter)`);
		return false;
	}

	file(root: Node): Config {
		const config: Config = { sign_in: 'optional', ask_name: true, data: {}, rooms: {} };
		const top = this.map(root, '');
		if (!top) return config;
		this.known(top, '', ['cloud']);
		const cloud = get(top, 'cloud');
		if (!cloud) {
			this.bad(root.line, '', 'missing cloud');
			return config;
		}
		const c = this.map(cloud, 'cloud');
		if (!c) return config;
		this.known(c, 'cloud', ['sign_in', 'name', 'types', 'data', 'rooms']);
		const si = get(c, 'sign_in');
		if (si) {
			const v = this.choice(si, 'cloud.sign_in', ['required', 'optional', 'none']);
			if (v) config.sign_in = v as Config['sign_in'];
		}
		const nm = get(c, 'name');
		if (nm) {
			const v = this.choice(nm, 'cloud.name', ['ask', 'none']);
			if (v) config.ask_name = v === 'ask';
		}
		const types = get(c, 'types');
		const te = types && this.map(types, 'cloud.types');
		if (te) {
			for (const [name, line, node] of te) {
				const path = join('cloud.types', name);
				if (!this.name(name, line, path)) continue;
				if (BUILT_IN.includes(name)) {
					this.bad(line, path, `${name} is a built-in type: pick another name`);
					continue;
				}
				this.types.set(name, node);
			}
			for (const [name, node] of this.types) this.named(name, node.line, join('cloud.types', name));
		}
		const data = get(c, 'data');
		const de = data && this.map(data, 'cloud.data');
		if (data && de) {
			if (de.length > LIMITS.variables) this.bad(data.line, 'cloud.data', `at most ${LIMITS.variables} variables`);
			for (const [name, line, node] of de) {
				const path = join('cloud.data', name);
				if (!this.name(name, line, path)) continue;
				const v = this.variable(node, path);
				if (v) config.data[name] = v;
			}
		}
		const rooms = get(c, 'rooms');
		const re = rooms && this.map(rooms, 'cloud.rooms');
		if (rooms && re) {
			if (re.length > LIMITS.room_kinds) this.bad(rooms.line, 'cloud.rooms', `at most ${LIMITS.room_kinds} kinds of room`);
			for (const [name, line, node] of re) {
				const path = join('cloud.rooms', name);
				if (!this.name(name, line, path)) continue;
				const r = this.room(node, path);
				if (r) config.rooms[name] = r;
			}
		}
		return config;
	}

	variable(n: Node, path: string): Variable | null {
		const e = this.map(n, path);
		if (!e) return null;
		const s = get(e, 'scope');
		if (!s) {
			this.bad(n.line, path, 'missing scope (shared, own or public)');
			return null;
		}
		const scope = this.choice(s, join(path, 'scope'), ['shared', 'own', 'public']) as Variable['scope'] | null;
		if (!scope) return null;
		let rate: Rate | undefined;
		const r = get(e, 'rate');
		if (r) {
			const v = this.rate(r, join(path, 'rate'));
			if (!v) return null;
			rate = v;
		}
		let who: Variable['who'] = 'everyone';
		const w = get(e, 'who');
		if (w) {
			if (scope !== 'shared') this.bad(w.line, join(path, 'who'), 'only a shared variable has who');
			else {
				const v = this.choice(w, join(path, 'who'), ['everyone', 'creator']);
				if (!v) return null;
				who = v as Variable['who'];
			}
		}
		const ty = this.ty(n, path, ['scope', 'rate', 'who', 'rank']);
		if (!ty) return null;
		const out: Variable = { scope, value: ty, who };
		if (rate) out.rate = rate;
		const o = get(e, 'rank');
		if (o) {
			const order = this.choice(o, join(path, 'rank'), ['asc', 'desc']);
			if (!order) return null;
			if (scope !== 'public' || (ty.type !== 'int' && ty.type !== 'number')) this.bad(o.line, join(path, 'rank'), 'only a public int or number can be ranked');
			else out.rank = order as 'asc' | 'desc';
		}
		return out;
	}

	room(n: Node, path: string): RoomKind | null {
		const e = this.map(n, path);
		if (!e) return null;
		this.known(e, path, ['max_members', 'state', 'messages']);
		const m = get(e, 'max_members');
		if (!m) {
			this.bad(n.line, path, 'missing max_members');
			return null;
		}
		const max = this.uint(m, join(path, 'max_members'), 2, LIMITS.members);
		if (max === null) return null;
		const room: RoomKind = { max_members: max, state: {}, messages: {} };
		const state = get(e, 'state');
		const se = state && this.map(state, join(path, 'state'));
		if (se) {
			for (const [name, line, node] of se) {
				const p = join(join(path, 'state'), name);
				if (!this.name(name, line, p)) continue;
				const ty = this.ty(node, p, []);
				if (ty) room.state[name] = ty;
			}
		}
		const messages = get(e, 'messages');
		const me = messages && this.map(messages, join(path, 'messages'));
		if (messages && me) {
			if (me.length > LIMITS.messages) this.bad(messages.line, join(path, 'messages'), `at most ${LIMITS.messages} kinds of message`);
			for (const [name, line, node] of me) {
				const p = join(join(path, 'messages'), name);
				if (!this.name(name, line, p)) continue;
				const x = this.map(node, p);
				if (!x) continue;
				const rn = get(x, 'rate');
				const rate = rn ? this.rate(rn, join(p, 'rate')) : { count: 10, per: 's' as Per };
				const ty = this.ty(node, p, ['rate']);
				if (!ty) continue;
				if ((ty.write ?? 'set') !== 'set' || ty.default !== undefined) this.bad(line, p, 'a message has no write rule or default');
				if (rate) room.messages[name] = { value: ty, rate };
			}
		}
		return room;
	}

	named(name: string, line: number, path: string): Ty | null {
		if (this.resolved.has(name)) return this.resolved.get(name)!;
		const node = this.types.get(name);
		if (!node) {
			this.bad(line, path, `unknown type ${name} (built in: ${BUILT_IN.join(', ')}; or one defined under cloud.types)`);
			return null;
		}
		if (this.resolving.includes(name)) {
			this.bad(line, path, `type ${name} refers to itself`);
			return null;
		}
		this.resolving.push(name);
		const ty = this.ty(node, join('cloud.types', name), []);
		this.resolving.pop();
		this.resolved.set(name, ty);
		return ty;
	}

	ty(n: Node, path: string, extra: string[]): Ty | null {
		const e = this.map(n, path);
		if (!e) return null;
		const t = get(e, 'type');
		if (!t) {
			this.bad(n.line, path, 'missing type');
			return null;
		}
		const name = this.text(t, join(path, 'type'));
		if (name === null) return null;
		const own: Record<string, string[]> = {
			int: ['min', 'max', 'write', 'step_max', 'default'],
			number: ['min', 'max', 'write', 'step_max', 'default'],
			bool: ['write', 'default'],
			enum: ['write', 'default', 'values'],
			string: ['max_length', 'pattern', 'write', 'default'],
			object: ['fields', 'write'],
			list: ['items', 'max_items', 'write'],
			map: ['key', 'value', 'max_entries']
		};
		this.known(e, path, ['type', ...extra, ...(own[name] ?? [])]);
		if (!BUILT_IN.includes(name)) return this.named(name, t.line, join(path, 'type'));
		let ty: Ty;
		switch (name) {
			case 'int':
			case 'number': {
				const read = (k: string) => {
					const x = get(e, k);
					return x ? (name === 'int' ? this.int(x, join(path, k)) : this.number(x, join(path, k))) : null;
				};
				const min = read('min');
				const max = read('max');
				if (min !== null && max !== null && min > max) this.bad(n.line, path, 'min is larger than max');
				const num: { type: 'int' | 'number'; min?: number; max?: number } = { type: name };
				if (min !== null) num.min = min;
				if (max !== null) num.max = max;
				ty = num;
				break;
			}
			case 'bool':
				ty = { type: 'bool' };
				break;
			case 'string': {
				const m = get(e, 'max_length');
				if (!m) {
					this.bad(n.line, path, 'missing max_length');
					return null;
				}
				const max_length = this.uint(m, join(path, 'max_length'), 1, LIMITS.length);
				if (max_length === null) return null;
				ty = { type: 'string', max_length };
				const p = get(e, 'pattern');
				if (p) {
					const text = this.text(p, join(path, 'pattern'));
					if (text === null) return null;
					if (text.length > 256) {
						this.bad(p.line, join(path, 'pattern'), 'a pattern has at most 256 characters');
						return null;
					}
					if (/\\[wsb]/.test(text)) {
						this.bad(p.line, join(path, 'pattern'), 'use [A-Za-z0-9_] or [ ] instead of \\w or \\s (and no \\b)');
						return null;
					}
					ty.pattern = text;
				}
				break;
			}
			case 'enum': {
				const values = get(e, 'values');
				if (!values) {
					this.bad(n.line, path, 'missing values');
					return null;
				}
				const p = join(path, 'values');
				if (values.kind !== 'seq') {
					this.bad(values.line, p, 'expected a list such as [a, b, c]');
					return null;
				}
				if (!values.items.length || values.items.length > LIMITS.enum_values) {
					this.bad(values.line, p, `1 to ${LIMITS.enum_values} values`);
					return null;
				}
				const out: string[] = [];
				for (const item of values.items) {
					const v = this.text(item, p);
					if (v === null) return null;
					if (!v || [...v].length > 100) this.bad(item.line, p, 'each value has 1 to 100 characters');
					else if (out.includes(v)) this.bad(item.line, p, `${v} appears twice`);
					else out.push(v);
				}
				ty = { type: 'enum', values: out };
				break;
			}
			case 'object': {
				const f = get(e, 'fields');
				if (!f) {
					this.bad(n.line, path, 'missing fields');
					return null;
				}
				const p = join(path, 'fields');
				const fe = this.map(f, p);
				if (!fe) return null;
				if (!fe.length || fe.length > LIMITS.fields) {
					this.bad(f.line, p, `1 to ${LIMITS.fields} fields`);
					return null;
				}
				const fields: Record<string, Ty> = {};
				for (const [k, line, node] of fe) {
					const fp = join(p, k);
					if (!this.name(k, line, fp)) continue;
					const x = this.ty(node, fp, []);
					if (x) fields[k] = x;
				}
				ty = { type: 'object', fields };
				break;
			}
			case 'list': {
				const m = get(e, 'max_items');
				if (!m) {
					this.bad(n.line, path, 'missing max_items');
					return null;
				}
				const max_items = this.uint(m, join(path, 'max_items'), 1, LIMITS.items);
				if (max_items === null) return null;
				const i = get(e, 'items');
				if (!i) {
					this.bad(n.line, path, 'missing items');
					return null;
				}
				const items = this.ty(i, join(path, 'items'), []);
				if (!items) return null;
				ty = { type: 'list', items, max_items };
				break;
			}
			default: {
				const m = get(e, 'max_entries');
				if (!m) {
					this.bad(n.line, path, 'missing max_entries');
					return null;
				}
				const max_entries = this.uint(m, join(path, 'max_entries'), 1, LIMITS.entries);
				if (max_entries === null) return null;
				const k = get(e, 'key');
				const v = get(e, 'value');
				if (!k || !v) {
					this.bad(n.line, path, 'a map needs key and value');
					return null;
				}
				const key = this.ty(k, join(path, 'key'), []);
				if (!key) return null;
				if (key.type !== 'string' && key.type !== 'enum') {
					this.bad(k.line, join(path, 'key'), 'a key is a string or an enum');
					return null;
				}
				if ((key.write ?? 'set') !== 'set' || key.default !== undefined) this.bad(k.line, join(path, 'key'), 'a key has no write rule or default');
				const value = this.ty(v, join(path, 'value'), []);
				if (!value) return null;
				ty = { type: 'map', key, value, max_entries };
			}
		}
		const w = get(e, 'write');
		if (w) {
			const numeric = ty.type === 'int' || ty.type === 'number';
			const v = this.choice(w, join(path, 'write'), numeric ? ['set', 'add', 'increase', 'decrease', 'once'] : ['set', 'once']);
			if (v === null) return null;
			if (v !== 'set') ty.write = v as Write;
		}
		const s = get(e, 'step_max');
		if (s) {
			const step = this.number(s, join(path, 'step_max'));
			if (step === null) return null;
			if (ty.write !== 'add' && ty.write !== 'increase' && ty.write !== 'decrease') this.bad(s.line, join(path, 'step_max'), 'step_max goes with write: add, increase or decrease');
			else if (step <= 0) this.bad(s.line, join(path, 'step_max'), 'step_max must be above 0');
			else ty.step_max = step;
		}
		const d = get(e, 'default');
		if (d) {
			const p = join(path, 'default');
			let v: unknown = null;
			if (ty.type === 'int') v = this.int(d, p);
			else if (ty.type === 'number') v = this.number(d, p);
			else if (ty.type === 'bool') v = this.boolean(d, p);
			else if (ty.type === 'string' || ty.type === 'enum') v = this.text(d, p);
			else this.bad(d.line, p, 'only a single value (not an object, list or map) has a default');
			if (v !== null) {
				const why = check(ty, v);
				if (why) this.bad(d.line, p, why);
				else ty.default = v;
			}
		}
		return ty;
	}
}

/** Reads and checks a `scrawlee.yml`: the config, or every problem found. */
export function readConfig(src: string): { config: Config } | { problems: Problem[] } {
	if (src.length > 64 * 1024) return { problems: [{ line: 1, path: '', message: 'the file is larger than 64 KB' }] };
	let root: Node | null;
	try {
		root = parseYaml(src);
	} catch (e) {
		if (e instanceof YamlError) return { problems: [{ line: e.line, path: '', message: e.message }] };
		throw e;
	}
	if (!root) return { problems: [{ line: 1, path: '', message: 'the file is empty' }] };
	const r = new Reader();
	const config = r.file(root);
	return r.problems.length ? { problems: r.problems } : { config };
}
