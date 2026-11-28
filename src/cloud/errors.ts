/**
 * Why something was refused. `code` is stable, check it rather than the
 * message:
 *
 * - `not_signed_in`: the person is not signed in on Scrawlee;
 * - `no_access`: they did not allow saving (or this value is not theirs);
 * - `read_only`: the Scrawl runs outside Scrawlee, it can only read;
 * - `rule`: a rule of `scrawlee.yml` (`details.rule`: `write`, `once`,
 *   `increase`, `decrease`, `step_max`, `min`, `max`, `max_entries`, `who`);
 * - `invalid`: the value does not match its type;
 * - `rate_limited`: too fast (`retryAfter` in seconds);
 * - `quota`: storage full;
 * - `busy`, `full`: Scrawlee is busy, or too many people are connected;
 * - `banned`: the creator removed this person from the Scrawl's cloud data;
 * - `unknown_variable`, `unknown_room`, `unknown_message`: not declared;
 * - `room_full`;
 * - `offline`, `timeout`, `unavailable`: Scrawlee could not be reached.
 */
export class CloudError extends Error {
	readonly code: string;
	readonly details: Record<string, unknown> | undefined;
	readonly retryAfter: number | undefined;

	constructor(code: string, message: string, details?: Record<string, unknown>, retryAfter?: number) {
		super(message);
		this.name = 'CloudError';
		this.code = code;
		this.details = details;
		this.retryAfter = retryAfter;
	}
}

/** An error frame or response body (`{code, message, details?}`). */
export function fromWire(e: unknown): CloudError {
	const o = (e && typeof e === 'object' ? e : {}) as { code?: unknown; message?: unknown; details?: unknown; retry_after?: unknown };
	const raw = typeof o.code === 'string' ? o.code : 'unavailable';
	const code = raw === 'cloud_full' ? 'full' : raw.replace(/^cloud_/, '');
	const details = o.details && typeof o.details === 'object' ? (o.details as Record<string, unknown>) : undefined;
	const after = typeof o.retry_after === 'number' ? o.retry_after : undefined;
	return new CloudError(code, String(o.message ?? code), details, after);
}

export const rule = (name: string, message: string) => new CloudError('rule', message, { rule: name });
export const invalid = (message: string) => new CloudError('invalid', message);
