# scrawlee

[![npm](https://img.shields.io/npm/v/scrawlee)](https://www.npmjs.com/package/scrawlee)

Talk to Scrawlee from a Scrawl. Today: **cloud data**, values saved and shared through Scrawlee, and **rooms**, people connected to your Scrawl at the same time. More will come in the same package.

- No dependencies, a few KB.
- Works with any framework, any bundler, or none.
- People keep control: they choose the name others see and what your Scrawl may save, and your Scrawl never gets their account or email.

## Install

```sh
npm install scrawlee
```

```js
import { cloud } from 'scrawlee'
```

Without a bundler:

```html
<script type="module">
  import { cloud } from 'https://www.scrawlee.com/sdk/v1.js'
</script>
```

## Declare your data: `scrawlee.yml`

Put a `scrawlee.yml` at the root of what you publish (with Vite and most frameworks: in `public/`). Scrawlee checks it when you publish and refuses it with every problem and its line.

```yaml
# yaml-language-server: $schema=https://www.scrawlee.com/schema/scrawlee.yml.json
cloud:
  sign_in: optional        # required only if your Scrawl cannot work without it
  data:
    visits: { scope: shared, type: int, default: 0, write: add, step_max: 1, rate: 10/min }
    best:   { scope: public, type: int, min: 0, write: increase, rank: desc }
    grid:
      scope: shared
      type: map
      max_entries: 400
      key: { type: string, max_length: 5, pattern: '[0-9]+,[0-9]+' }
      value: { type: enum, values: [x, o] }
    prefs:
      scope: own
      type: object
      fields:
        theme: { type: enum, values: [light, dark] }
  rooms:
    match:
      max_members: 4
      state:
        turn: { type: int, min: 0, default: 0 }
      messages:
        move: { type: object, rate: 20/s, fields: { x: { type: int }, y: { type: int } } }
```

- `scope`: `shared` (one value for everyone), `own` (each person's, only they read it), `public` (each person's, everyone can read it).
- Types: `int`, `number`, `bool`, `string` (with `max_length`, optional `pattern`), `enum`, `object`, `list` (`max_items`), `map` (`max_entries`, `key`, `value`), and your own under `types:`.
- Rules: `write: add | increase | decrease | once`, `step_max`, `rate` (per person), `who: creator` (only you write a shared value), `rank` (rankings of a public number).

## Values

```js
const me = await cloud.ready()
// { mode: 'scrawlee', user: { id, name } | null, access: 'write' | 'read' | 'none' | null, ... }

const best = cloud.data('best')
await best.get()                      // yours
await best.get({ user: someone.id })  // someone else's public value
await best.set(1200)                  // resolves once Scrawlee stored it
const stop = best.watch((v) => show(v))
const { entries, me: mine } = await best.ranking({ limit: 10 })

const visits = cloud.data('visits')
await visits.add(1)

// A map is read and written by key.
const grid = cloud.data('grid')
await grid.set('3,4', 'x')
await grid.delete('3,4')
grid.watch((all, change) => draw(all))
await grid.entries({ limit: 100 })
```

The first write opens Scrawlee's consent panel. To open it at a moment you choose (a button, a step of your Scrawl), call `await cloud.ask()`.

## Rooms

```js
const room = await cloud.room('match').join()   // a room with space left
// or: await cloud.room('match').join('friends-42')  (the room this code names)

room.members                                     // [{ id, name }]
room.on('join', (m) => {}); room.on('leave', (m) => {})
room.on('move', (data, from) => {})
room.send('move', { x: 1, y: 2 })                // to everyone else
room.send('move', { x: 1, y: 2 }, { to: memberId })
await room.state.set('turn', 2)
room.state.watch('turn', (v) => {})
room.leave()
```

Messages are sent without waiting; a refused one arrives on `room.on('error')`. After a lost connection the package reconnects, follows your values again and rejoins your rooms (`room.on('reset')`).

## Errors

Every refusal rejects with a `CloudError` whose `code` is stable: `not_signed_in`, `no_access`, `read_only`, `rule` (`error.details.rule` says which: `increase`, `step_max`, `max`...), `invalid`, `rate_limited` (`error.retryAfter` in seconds), `quota`, `banned`, `room_full`, `unknown_variable`, `offline`, `timeout`, `unavailable`.

```js
try {
  await best.set(10)
} catch (e) {
  if (e.code === 'rule') console.log('not a new best')
}
```

## Where it runs

- **On Scrawlee** (`mode: 'scrawlee'`): the Scrawl page holds the person's session and relays; your Scrawl gets an id made for it only and the name they chose.
- **Opened at its own address** (`<id>.scrawlee.me`, `mode: 'outside'`): reading only (`shared` and `public` values, rooms aside). Writes reject with `read_only`.
- **On a development server** (`localhost`, `mode: 'local'`): a local Scrawlee in your browser. Data stays in the browser, each tab is another person (open two to test a room), the rules of your `scrawlee.yml` apply with Scrawlee's messages, and a small panel stands in for the consent panel. `cloud.resetLocalData()` starts over. Force it anywhere with `cloud.configure({ mode: 'local' })`.

## React, Vue, Svelte

```jsx
import { useCloud } from 'scrawlee/react'
const best = useCloud('best')            // the value, kept up to date
```

```js
import { useCloud } from 'scrawlee/vue'
const best = useCloud('best')            // a ref
```

```svelte
<script>
  import { cloud } from 'scrawlee'
  const best = cloud.data('best')
</script>
{$best}
```

Pages rendered on a server or at build time can import the package: it connects only on the first call, in the browser.

## Rules

Read Scrawlee's terms: a Scrawl must not let people send each other hurtful, hateful or sexual content, harassment or contact details (a free chat is the example of what is not allowed), and may require signing in only if it cannot work without it. The name someone shares must never decide who may use your Scrawl.

## License

MIT
