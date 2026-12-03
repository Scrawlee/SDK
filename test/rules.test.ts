import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudError } from '../src/cloud/errors.ts';
import { apply, check, initial, target } from '../src/cloud/rules.ts';
import type { Ty, Variable } from '../src/cloud/types.ts';

const code = (f: () => unknown) => {
	try {
		f();
	} catch (e) {
		assert.ok(e instanceof CloudError);
		return e.details?.rule ? `${e.code}:${String(e.details.rule)}` : e.code;
	}
	return 'ok';
};

test('values are checked against their type', () => {
	const ty: Ty = {
		type: 'object',
		fields: {
			level: { type: 'int', min: 0, max: 10 },
			name: { type: 'string', max_length: 3, pattern: '[a-z]+' },
			tags: { type: 'list', max_items: 2, items: { type: 'enum', values: ['a', 'b'] } }
		}
	};
	assert.equal(check(ty, { level: 3, name: 'abc', tags: ['a'] }), null);
	assert.equal(check(ty, { level: 3.5 }), 'level: expected a whole number');
	assert.equal(check(ty, { level: 11 }), 'level: above the maximum 10');
	assert.equal(check(ty, { name: 'abcd' }), 'name: at most 3 characters');
	assert.equal(check(ty, { name: 'AB' }), 'name: does not match the pattern [a-z]+');
	assert.equal(check(ty, { tags: ['a', 'b', 'a'] }), 'tags: at most 2 items');
	assert.equal(check(ty, { other: 1 }), 'unknown field other');
	assert.equal(check(ty, { level: null }), null);
	assert.equal(check({ type: 'string', max_length: 2 }, '😀😀'), null, 'characters, not UTF-16 units');
});

test('write rules', () => {
	const counter: Ty = { type: 'int', write: 'add', step_max: 1, default: 0, max: 2 };
	assert.equal(apply(counter, 'add', undefined, 1), 1);
	assert.equal(apply(counter, 'add', 1, 1), 2);
	assert.equal(code(() => apply(counter, 'add', 2, 1)), 'rule:max');
	assert.equal(code(() => apply(counter, 'add', 0, 2)), 'rule:step_max');
	assert.equal(code(() => apply(counter, 'set', 0, 1)), 'rule:write');
	assert.equal(code(() => apply(counter, 'delete', 0, undefined)), 'rule:write');
	const best: Ty = { type: 'number', write: 'increase' };
	assert.equal(apply(best, 'set', 5, 6), 6);
	assert.equal(code(() => apply(best, 'set', 5, 4)), 'rule:increase');
	assert.equal(apply(best, 'set', 5, 5), 5, 'the same value again changes nothing');
	assert.equal(code(() => apply(best, 'add', 5, -1)), 'rule:write');
	const once: Ty = { type: 'bool', write: 'once' };
	assert.equal(apply(once, 'set', undefined, true), true);
	assert.equal(code(() => apply(once, 'set', true, false)), 'rule:once');
	assert.equal(code(() => apply({ type: 'string', max_length: 3 }, 'add', undefined, 1)), 'rule:write');
	assert.equal(code(() => apply({ type: 'int' }, 'add', 1, 1)), 'rule:write');
	assert.equal(code(() => apply({ type: 'int', write: 'add' }, 'add', 1, 0.5)), 'invalid');
	// Without the stored value, only what does not depend on it is checked.
	assert.equal(apply(best, 'set', undefined, 1, false), 1);
	assert.equal(code(() => apply(counter, 'add', undefined, 5, false)), 'rule:step_max');
});

test('maps are read and written by key', () => {
	const v: Variable = { scope: 'shared', who: 'everyone', value: { type: 'map', max_entries: 5, key: { type: 'string', max_length: 3 }, value: { type: 'int' } } };
	assert.deepEqual(target(v, 'abc'), { ty: { type: 'int' }, key: 'abc' });
	assert.equal(code(() => target(v, 'abcd')), 'invalid');
	assert.equal(code(() => target(v, undefined)), 'invalid');
	assert.deepEqual(initial(v.value), {});
});
