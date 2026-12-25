// The address of Scrawlee, as people give it to `configure`.

import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { withoutEndSlashes } from '../src/site.ts';

test('slashes at the end of an address go away', () => {
	const given = ['https://a.example', 'https://a.example/', 'https://a.example///', 'a/b/', '///', ''];
	deepEqual(given.map(withoutEndSlashes), ['https://a.example', 'https://a.example', 'https://a.example', 'a/b', '', '']);
});

test('a long run of slashes takes no time', () => {
	const address = '/'.repeat(200_000) + 'x';
	const start = performance.now();
	equal(withoutEndSlashes(address), address);
	ok(performance.now() - start < 200);
});
