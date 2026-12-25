// What every part of the package knows about Scrawlee.

export const SITE = 'https://www.scrawlee.com';
/** How long the Scrawl's page has to answer before the Scrawl is taken to run elsewhere, in milliseconds. */
export const BRIDGE_WAIT = 3000;

/** An address without the `/` at its end, in one pass whatever its length. */
export function withoutEndSlashes(address: string): string {
	let end = address.length;
	while (end > 0 && address[end - 1] === '/') end--;
	return address.slice(0, end);
}
