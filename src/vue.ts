// Vue helpers: `useCloud('score')` gives a ref kept up to date.
//
//   import { useCloud, useCloudMe } from 'scrawlee/vue'

import { getCurrentScope, onScopeDispose, shallowRef, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { cloud } from './index.ts';
import type { Me } from './cloud/types.ts';
import type { ReadOptions } from './cloud/client.ts';

/**
 * A value of `scrawlee.yml` as a ref (`undefined` until it arrives). The
 * name and options may be refs or getters. A map without `key`: its entries.
 */
export function useCloud<T = unknown>(name: MaybeRefOrGetter<string>, options: MaybeRefOrGetter<ReadOptions> = {}): Ref<T | undefined> {
	const value = shallowRef<T | undefined>(undefined);
	let stop: (() => void) | null = null;
	const off = watch(
		() => [toValue(name), toValue(options)] as const,
		([n, o]) => {
			stop?.();
			value.value = undefined;
			stop = cloud.data<T>(n).watch((v) => (value.value = v), { ...o });
		},
		{ immediate: true, deep: true }
	);
	if (getCurrentScope())
		onScopeDispose(() => {
			off();
			stop?.();
		});
	return value;
}

/** Who is here and what they allowed (`null` until known), as a ref. */
export function useCloudMe(): Ref<Me | null> {
	const me = shallowRef<Me | null>(cloud.me);
	cloud.ready().then((m) => (me.value = m), () => {});
	const off = cloud.on('access', (m) => (me.value = m));
	if (getCurrentScope()) onScopeDispose(off);
	return me;
}
