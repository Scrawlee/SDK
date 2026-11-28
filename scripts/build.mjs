// Builds `dist/`: the package's modules (index, react, vue) with their
// types, and `dist/cdn/` for pages without a bundler, which Scrawlee serves
// at https://www.scrawlee.com/sdk/v1.js.

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });

const common = { bundle: true, format: 'esm', target: 'es2020', platform: 'browser', legalComments: 'none', logLevel: 'warning' };

// Package modules: react and vue stay imports; the helpers share index.js,
// and the local mode is a chunk of its own, loaded only when used.
await build({
	...common,
	entryPoints: ['src/index.ts', 'src/react.ts', 'src/vue.ts'],
	outdir: 'dist',
	splitting: true,
	chunkNames: 'chunks/[name]-[hash]',
	external: ['react', 'vue'],
	minifySyntax: true
});

// For a <script type="module"> without a bundler: `v1.js`, and the local
// mode as `v1-local.js`, fetched only on a development server. Stable names
// (Scrawlee serves them at fixed addresses), each file self-contained: the
// two only exchange frames, so one may be newer than the other.
const localAside = {
	name: 'local-aside',
	setup(b) {
		b.onResolve({ filter: /^\.\/local\.ts$/ }, () => ({ path: './v1-local.js', external: true }));
	}
};
await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/cdn/v1.js', minify: true, plugins: [localAside] });
await build({ ...common, entryPoints: ['src/cloud/local.ts'], outfile: 'dist/cdn/v1-local.js', minify: true });

execFileSync('npx', ['tsc', '--emitDeclarationOnly', '--declaration', '--outDir', 'dist'], { stdio: 'inherit' });
