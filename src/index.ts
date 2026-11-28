// scrawlee: what a Scrawl uses to talk to Scrawlee.
//
//   import { cloud } from 'scrawlee'
//
// Each part is its own export, so a bundler keeps only what a Scrawl uses.

import { Cloud } from './cloud/client.ts';

/** Cloud data: values stored and shared through Scrawlee, live rooms. */
export const cloud = new Cloud();

export { Cloud, Data, Room, RoomKind, RoomState } from './cloud/client.ts';
export type { CloudOptions, Entry, RankEntry, ReadOptions } from './cloud/client.ts';
export { CloudError } from './cloud/errors.ts';
export type { Access, Config, Me, Mode, Person, Status, Ty, Variable, RoomKind as RoomKindConfig } from './cloud/types.ts';
