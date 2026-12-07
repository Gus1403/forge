# Add-on contract (v2)

Forge loads an optional local add-on when `addons.path` in the server config names an absolute directory. The directory must contain `index.mjs` with a default export whose `version` is `1` or `2`. Version 2 adds optional priority defaults; version 1 add-ons remain valid. A missing or invalid configured add-on stops startup with a clear error. Add-ons run as trusted server code.

```json
{ "addons": { "path": "/absolute/path/to/forge-addon" } }
```

| Section | Fields | Meaning |
| --- | --- | --- |
| `lifecycle` | `ownerTag`, `tagLabels`, `parse` | Bracketed owner tag, display labels keyed by event tag, and a parser for incoming event text. `parse(raw, { redact, short })` returns `{ tag, body, text, who?, stage? }` or `null`. |
| `boards` | `definitions`, `routines`, `folders`, `ownerLabel`, `namingPrefixes` | Board and routine definitions use the config schemas. Visible sidebar folders are `{ id, label, prefixes }`; omit routine boards from `folders`. |
| `questions` | `channel`, `description`, `hooks` | Transport identifier, user facing channel description, and executable hook paths in config `hooks` format. |
| `pageProvider` | `pattern`, `pathIdPattern`, `apiPath`, `actor`, `keyFile`, `keyName`, `apiUrl`, `apiUrlEnv`, `registryFile`, `syncObject` | External page URL regular expression, ID extraction expression (one capture), API route and actor, credentials, local page registry, and the optional page draft API name. Generic pages use `pageSync`. |
| `notifier` | `notifyQuestion` | Absolute executable path. It receives one JSON argument and returns a JSON receipt with `notifyId`; the server owns retry and deduplication state. |
| `sessionPolicy` | `ownerTag`, `pickAccount`, `messageSession` | Owner message prefix, account selection and session message executable paths. |
| `priority` (v2) | `timeZone`, `defaultCurrency`, `currencyWeights`, `formatStale`, `formatNudge` | Installation defaults for local due dates, amounts and the wording of Forge's own session messages. `formatStale({id, daysOpen, due, label})` and `formatNudge({code, label})` (a job that died or finished with its session idle) return a session message. Explicit config values override the first three defaults. |

The server applies add-on board definitions, question hooks, notifier and page provider after reading config, then validates the resulting config. An add-on must preserve persisted board, card, question, notification and external page identifiers. Without an add-on, Forge uses the boards in its config, generic event parsing, `[OWNER]` for owner messages, and no external page or notification transport.

## Web facing state

`GET /api/state` and state stream snapshots expose `boards` with `{ id, name, columns, groups, namePrefix, customers?, routines? }`, plus an `addon` object with stable fields:

```json
{
  "addon": {
    "ownerLabel": "Owner",
    "ownerTag": "[OWNER]",
    "tagLabels": {},
    "folders": [{ "id": "work", "label": "Work", "prefixes": [] }],
    "namingPrefixes": [],
    "questionChannel": null,
    "questionDescription": null
  }
}
```

The client reads these fields at runtime. Executable paths and credentials never enter the response. A missing add-on derives `folders` and `namingPrefixes` from the configured non-routine boards; the other fields use the generic values shown above. Contract changes require a new version and migration notes.

Normalized conversation events keep `from: "owner"` for a message tagged with the configured `ownerTag`. The client uses `ownerTag` to strip the visible prefix and `ownerLabel` to label the owner; stored conversation identity stays stable when an add-on changes the tag.

## Version 2 migration

Version 1 add-ons continue to load. To move installation-specific question defaults into an add-on, change `version` to `2` and add `priority`. Without it, Forge uses UTC for local due dates, USD for amounts without a currency, unit weights for currency comparisons, and an English stale-question message. Existing stored due timestamps and amounts are unchanged.
