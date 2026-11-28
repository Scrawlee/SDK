// The scrawlee.yml shown in the README is a valid one.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readConfig } from '../src/cloud/yaml.ts';

test('the README example is accepted', () => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	const yml = /```yaml\n([\s\S]*?)```/.exec(readme)?.[1] ?? '';
	const r = readConfig(yml);
	assert.ok('config' in r, JSON.stringify(r));
});
