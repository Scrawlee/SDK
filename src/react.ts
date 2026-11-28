// React helpers: `useCloud('score')` gives the value, kept up to date.
//
//   import { useCloud, useCloudMe } from 'scrawlee/react'

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { cloud } from './index.ts';
import type { Me } from './cloud/types.ts';
import type { ReadOptions } from './cloud/client.ts';

/**
 * A value of `scrawlee.yml`, kept up to date (`undefined` until it arrives).
 * A map without `key`: its entries. Write with `cloud.data(name).set(...)`.
 */
export function useCloud<T = unknown>(name: string, options: ReadOptions = {}): T | undefined {
	const { key, user } = options;
	const [store] = useState(() => ({ value: undefined as T | undefined, name, key, user }));
	const subscribe = useCallback(
		(notify: () => void) => {
			store.value = undefined;
			const o: ReadOptions = {};
			if (key !== undefined) o.key = key;
			if (user !== undefined) o.user = user;
			return cloud.data<T>(name).watch((v) => {
				store.value = v;
				notify();
			}, o);
		},
		[name, key, user, store]
	);
	return useSyncExternalStore(
		subscribe,
		() => store.value,
		() => undefined
	);
}

/** Who is here and what they allowed (`null` until known), kept up to date. */
export function useCloudMe(): Me | null {
	const [me, setMe] = useState<Me | null>(cloud.me);
	useEffect(() => {
		let live = true;
		cloud.ready().then((m) => live && setMe(m), () => {});
		const off = cloud.on('access', (m) => setMe(m));
		return () => {
			live = false;
			off();
		};
	}, []);
	return me;
}
