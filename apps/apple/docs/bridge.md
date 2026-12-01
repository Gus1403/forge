# The bridge between the app and Forge's web page

Only the main frame of the paired device host is heard; anything malformed is dropped.

## Web → app

`window.webkit?.messageHandlers?.forge?.postMessage(message)`

| Message | When |
|---|---|
| `{ type: 'needs', count: 3 }` | Para ti's count changes. Menu bar, Dock and icon badge. |
| `{ type: 'thread', id: '<card id>', title: 'Precios' }` | A thread is on screen. Dropped files go to it. |
| `{ type: 'thread', id: null }` | No thread is on screen. |

The page needs none of them to work: the app's own script reports `location.hash`, and the app resolves `#/card/<key>`
and the count from `GET /api/state` (every minute on the Mac, and whenever the app comes forward).

## App → web

To open a thread the app dispatches `forge-native` on `window` (`detail: { type: 'open-thread', id }`) and sets
`location.hash` to `#/card/<card id>`, an address the page already understands.

## Links the page may use

`forge://settings` opens the app's own settings (on iPhone they are also in the icon's long-press menu).
`forge://thread/<card id>` opens a thread. `forge://pair?…` always asks before pairing.

The page can tell it is inside the app by `ForgeApp/` in the user agent.
