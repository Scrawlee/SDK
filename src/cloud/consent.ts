// The local stand-in for Scrawlee's consent panel, drawn in the corner of
// the page while developing (on Scrawlee, the Scrawl page draws the real
// one). In a shadow root so the Scrawl's styles do not reach it.

import type { Access } from './types.ts';

export type NameChoice = 'username' | 'anon' | 'none';

export function askConsent(askName: boolean, canWrite: boolean): Promise<{ name: NameChoice; access: Access } | null> {
	return new Promise((resolve) => {
		const host = document.createElement('div');
		host.setAttribute('data-scrawlee-local', '');
		const root = host.attachShadow({ mode: 'open' });
		let name: NameChoice = askName ? 'username' : 'none';
		let access: Access = canWrite ? 'write' : 'read';
		const seg = (key: string, options: [string, string][], current: string) =>
			`<div class="seg" role="radiogroup" data-k="${key}">${options
				.map(([v, l]) => `<button type="button" role="radio" aria-checked="${v === current}" data-v="${v}">${l}</button>`)
				.join('')}</div>`;
		root.innerHTML = `
<style>
:host { all: initial; }
.card { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; width: min(340px, calc(100vw - 32px)); box-sizing: border-box;
  font: 14px/1.4 system-ui, sans-serif; color: #12131a; background: #fff; border-radius: 16px; padding: 16px;
  box-shadow: 0 12px 40px rgba(0,0,0,.22); }
.top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
b { font-size: 16px; }
.tag { font-size: 12px; color: #5b5f6e; background: #eef0f5; border-radius: 99px; padding: 2px 8px; }
.lbl { font-size: 12px; color: #5b5f6e; margin: 10px 0 6px; }
.seg { display: flex; gap: 4px; background: #eef0f5; border-radius: 99px; padding: 3px; }
.seg button { flex: 1; border: 0; background: transparent; border-radius: 99px; padding: 6px 8px; font: inherit; font-size: 13px; color: #12131a; cursor: pointer; }
.seg button[aria-checked="true"] { background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.12); font-weight: 600; }
.seg button:disabled { opacity: .4; cursor: default; }
.row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; }
.row button { border: 0; border-radius: 99px; padding: 8px 14px; font: inherit; font-weight: 600; cursor: pointer; background: #eef0f5; color: #12131a; }
.row .go { background: #0f5bff; color: #fff; }
@media (prefers-color-scheme: dark) {
  .card { background: #1c1d24; color: #f2f3f7; }
  .tag, .lbl { color: #a4a8b8; }
  .tag, .seg, .row button { background: #2a2c35; color: #f2f3f7; }
  .seg button { color: #f2f3f7; }
  .seg button[aria-checked="true"] { background: #3a3d49; }
}
</style>
<div class="card" role="dialog" aria-label="Cloud data">
  <div class="top"><b>Cloud data</b><span class="tag">Local test</span></div>
  ${askName ? `<div class="lbl">Name</div>${seg('name', [['username', 'Username'], ['anon', 'Random'], ['none', 'None']], name)}` : ''}
  <div class="lbl">Cloud</div>${seg('access', [['write', 'Save and share'], ['read', 'Read only'], ['none', 'Off']], access)}
  <div class="row"><button type="button" class="no">Not now</button><button type="button" class="go">Continue</button></div>
</div>`;
		if (!canWrite) root.querySelector<HTMLButtonElement>('[data-k="access"] [data-v="write"]')!.disabled = true;
		root.querySelectorAll<HTMLElement>('.seg').forEach((g) =>
			g.addEventListener('click', (e) => {
				const b = (e.target as HTMLElement).closest('button');
				if (!b || b.disabled) return;
				g.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
				if (g.dataset.k === 'name') name = b.dataset.v as NameChoice;
				else access = b.dataset.v as Access;
			})
		);
		const done = (v: { name: NameChoice; access: Access } | null) => {
			host.remove();
			resolve(v);
		};
		root.querySelector('.no')!.addEventListener('click', () => done(null));
		root.querySelector('.go')!.addEventListener('click', () => done({ name, access }));
		document.body.append(host);
		root.querySelector<HTMLButtonElement>('.go')!.focus();
	});
}
