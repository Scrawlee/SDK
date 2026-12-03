// Value checks and write rules, the same as Scrawlee's (`api`
// src/cloud/config.rs `check`, src/cloud/data.rs `apply`). Scrawlee checks
// everything again: these only let a Scrawl hear about a mistake before
// sending, and run the local mode.

import { invalid, rule } from './errors.ts';
import type { Ty, Variable } from './types.ts';

const SAFE_INT = 2 ** 53 - 1;

const patterns = new Map<string, RegExp | null>();
function matches(pattern: string, text: string): boolean | null {
	let re = patterns.get(pattern);
	if (re === undefined) {
		try {
			re = new RegExp(`^(?:${pattern})$`, 'u');
		} catch {
			re = null; // a pattern only Scrawlee's engine reads: it decides
		}
		patterns.set(pattern, re);
	}
	return re ? re.test(text) : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function range(n: number, min: number | undefined, max: number | undefined): string | null {
	if (min !== undefined && n < min) return `below the minimum ${min}`;
	if (max !== undefined && n > max) return `above the maximum ${max}`;
	return null;
}

/** Why `v` is not a value of `ty`, or `null` when it is. */
export function check(ty: Ty, v: unknown): string | null {
	switch (ty.type) {
		case 'int':
			if (typeof v !== 'number' || !Number.isInteger(v) || Math.abs(v) > SAFE_INT) return 'expected a whole number';
			return range(v, ty.min, ty.max);
		case 'number':
			if (typeof v !== 'number' || !Number.isFinite(v)) return 'expected a number';
			return range(v, ty.min, ty.max);
		case 'bool':
			return typeof v === 'boolean' ? null : 'expected true or false';
		case 'string': {
			if (typeof v !== 'string') return 'expected a text';
			if ([...v].length > ty.max_length) return `at most ${ty.max_length} characters`;
			if (ty.pattern !== undefined && matches(ty.pattern, v) === false) return `does not match the pattern ${ty.pattern}`;
			return null;
		}
		case 'enum':
			if (typeof v !== 'string') return 'expected one of the values';
			return ty.values.includes(v) ? null : `${JSON.stringify(v)} is not one of ${ty.values.join(', ')}`;
		case 'object': {
			if (!isObject(v)) return 'expected an object';
			for (const [k, val] of Object.entries(v)) {
				const f = ty.fields[k];
				if (!f) return `unknown field ${k}`;
				if (val === null) continue;
				const e = check(f, val);
				if (e) return `${k}: ${e}`;
			}
			return null;
		}
		case 'list': {
			if (!Array.isArray(v)) return 'expected a list';
			if (v.length > ty.max_items) return `at most ${ty.max_items} items`;
			for (let i = 0; i < v.length; i++) {
				const e = check(ty.items, v[i]);
				if (e) return `item ${i}: ${e}`;
			}
			return null;
		}
		case 'map': {
			if (!isObject(v)) return 'expected a map';
			const entries = Object.entries(v);
			if (entries.length > ty.max_entries) return `at most ${ty.max_entries} entries`;
			for (const [k, val] of entries) {
				const ke = check(ty.key, k);
				if (ke) return `key ${JSON.stringify(k)}: ${ke}`;
				const e = check(ty.value, val);
				if (e) return `${k}: ${e}`;
			}
			return null;
		}
	}
}

/** The value before any write. */
export function initial(ty: Ty): unknown {
	if (ty.default !== undefined) return ty.default;
	if (ty.type === 'map') return {};
	if (ty.type === 'list') return [];
	return null;
}

/** The type a write or read lands on (a map's value type, with its key). */
export function target(v: Variable, key: string | undefined): { ty: Ty; key: string } {
	if (v.value.type === 'map') {
		if (key === undefined) throw invalid('a map is read and written by key (or listed with entries)');
		const e = check(v.value.key, key);
		if (e) throw invalid(`key: ${e}`);
		return { ty: v.value.value, key };
	}
	if (key !== undefined) throw invalid('only a map takes a key');
	return { ty: v.value, key: '' };
}

export type Op = 'set' | 'add' | 'delete';

const numeric = (ty: Ty) => ty.type === 'int' || ty.type === 'number';
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * A write applied to the value stored now (`old`: `undefined` when nothing
 * is stored). Returns the new value, or `undefined` for a deletion.
 * `known: false` checks only what does not depend on the stored value.
 */
export function apply(ty: Ty, op: Op, old: unknown, value: unknown, known = true): unknown {
	const write = ty.write ?? 'set';
	if (op === 'delete') {
		if (write !== 'set') throw rule('write', 'this value cannot be deleted (its write rule is not set)');
		return undefined;
	}
	if (op === 'set') {
		if (value === undefined) throw invalid('set needs a value');
		const e = check(ty, value);
		if (e) throw invalid(e);
		if (write === 'add') throw rule('write', 'this value only changes with add');
		if (!known) return value;
		if (write === 'once' && old !== undefined) throw rule('once', 'this value is already set');
		if (write === 'increase' || write === 'decrease') {
			const o = num(old);
			const n = num(value);
			if (o !== undefined && n !== undefined) {
				// The same value again is accepted and changes nothing.
				const up = write === 'increase';
				if ((up && n < o) || (!up && n > o)) throw rule(write, up ? 'this value can only increase' : 'this value can only decrease');
				if (ty.step_max !== undefined && Math.abs(n - o) > ty.step_max) throw rule('step_max', `it changes by ${ty.step_max} at most at a time`);
			}
		}
		return value;
	}
	if (!numeric(ty)) throw rule('write', 'add is for an int or a number');
	const n = num(value);
	if (n === undefined) throw invalid('add needs a number');
	const fits = write === 'add' || (write === 'increase' && n > 0) || (write === 'decrease' && n < 0);
	if (!fits) throw rule('write', 'this value does not change with add (or not in that direction)');
	if (ty.step_max !== undefined && Math.abs(n) > ty.step_max) throw rule('step_max', `it changes by ${ty.step_max} at most at a time`);
	if (ty.type === 'int' && !Number.isInteger(n)) throw invalid('add needs a whole number here');
	if (!known) return undefined;
	const sum = (num(old) ?? num(initial(ty)) ?? 0) + n;
	const e = check(ty, sum);
	if (e) throw rule(e.includes('maximum') ? 'max' : 'min', `the result is ${e}`);
	return sum;
}
