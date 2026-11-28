// The shapes Scrawlee uses for a checked `scrawlee.yml` (as the site sends
// it to the app) and for what the package hands to apps.

export type Write = 'set' | 'add' | 'increase' | 'decrease' | 'once';
export type Per = 's' | 'min' | 'hour' | 'day';

interface Common {
	write?: Write;
	step_max?: number;
	default?: unknown;
}

/** What a value may be, and how it may be written. */
export type Ty = Common &
	(
		| { type: 'int'; min?: number; max?: number }
		| { type: 'number'; min?: number; max?: number }
		| { type: 'bool' }
		| { type: 'string'; max_length: number; pattern?: string }
		| { type: 'enum'; values: string[] }
		| { type: 'object'; fields: Record<string, Ty> }
		| { type: 'list'; items: Ty; max_items: number }
		| { type: 'map'; key: Ty; value: Ty; max_entries: number }
	);

export interface Rate {
	count: number;
	per: Per;
}

export interface Variable {
	scope: 'shared' | 'own' | 'public';
	value: Ty;
	rate?: Rate;
	who: 'everyone' | 'creator';
	rank?: 'asc' | 'desc';
}

export interface RoomKind {
	max_members: number;
	state: Record<string, Ty>;
	messages: Record<string, { value: Ty; rate: Rate }>;
}

/** A checked `scrawlee.yml`. */
export interface Config {
	sign_in: 'required' | 'optional' | 'none';
	ask_name: boolean;
	data: Record<string, Variable>;
	rooms: Record<string, RoomKind>;
}

/** Someone, as this Scrawl knows them: an id made for this Scrawl only and
 * the name they chose to show (`null`: no name, show "Anonymous"). */
export interface Person {
	id: string;
	name: string | null;
}

/**
 * Where the Scrawl runs:
 * - `scrawlee`: on its Scrawlee page, with the person's choices;
 * - `outside`: opened at its own address, reading only;
 * - `local`: on a development server, with data kept in this browser;
 * - `unavailable`: anywhere else (nothing to talk to).
 */
export type Mode = 'scrawlee' | 'outside' | 'local' | 'unavailable';

/** What the person allowed this Scrawl: save and share, only read, or nothing. */
export type Access = 'write' | 'read' | 'none';

export interface Me {
	mode: Mode;
	/** Inside a Scrawlee page (or the local stand-in for one). */
	inside: boolean;
	signedIn: boolean;
	/** `null` until the person answered (or when they gave nothing). */
	user: Person | null;
	/** `null` until the person answered. */
	access: Access | null;
	config: Config | null;
}

export type Status = 'connecting' | 'online' | 'offline' | 'read-only' | 'unavailable';
