// scrawlee.yml is read exactly as Scrawlee reads it: the expected results
// in fixtures/*.expected.json come from Scrawlee's own parser.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseYaml, readConfig } from '../src/cloud/yaml.ts';

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');

for (const name of ['example', 'styles', 'bad']) {
	test(`${name}.yml reads as on Scrawlee`, () => {
		const expected = JSON.parse(fixture(`${name}.expected.json`));
		assert.deepStrictEqual(readConfig(fixture(`${name}.yml`)), expected);
	});
}

test('YAML features Scrawlee refuses', () => {
	for (const [src, why] of [
		['a: &x 1\nb: *x\n', /anchors/],
		['a: !tag 1\n', /tags/],
		['a: |\n  text\n', /block texts/],
		['a: 1\na: 2\n', /duplicate key a/],
		['a: 1\n---\nb: 2\n', /one document/],
		['a:\n\t- 1\n', /tabs/]
	] as const) {
		assert.throws(() => parseYaml(src), why, src);
	}
});

test('block lists, nested maps and comments', () => {
	const n = parseYaml('# top\nlist:\n  - one # c\n  - two: 2\n    three: 3\n  - [a, "b, c"]\nflow: {a: {b: [1, 2]}}\n');
	assert.equal(n?.kind, 'map');
	const plain = (x: unknown): unknown => {
		const v = x as { kind: string; text?: string; items?: unknown[]; entries?: [string, number, unknown][] };
		if (v.kind === 'scalar') return v.text;
		if (v.kind === 'seq') return v.items!.map(plain);
		return Object.fromEntries(v.entries!.map(([k, , c]) => [k, plain(c)]));
	};
	assert.deepEqual(plain(n), { list: ['one', { two: '2', three: '3' }, ['a', 'b, c']], flow: { a: { b: ['1', '2'] } } });
});
