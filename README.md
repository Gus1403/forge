# Forge

Forge is a local board for Claude Code and Codex sessions. It watches sessions, keeps their cards, questions and notes together, and serves a web interface and CLI from one Node.js server.

## Install

Use Node.js 22, then install the packages:

```sh
npm --prefix server ci
npm --prefix web ci
npm --prefix e2e ci
```

Copy `config.example.json` to your own config path, set your boards, agents and authentication, and start with `npm start`. For a local trial, set `auth.mode` to `none` and `FORJA_ALLOW_NO_AUTH=1`; the primary server listens on loopback. `FORJA_CONFIG` can point to another config file. Run `npm run check` to verify the server, web app and browser flow.

Optional local add-ons supply custom boards, question channels and external pages. See [the add-on contract](docs/ref-addons.md). Forge uses [subswitch](https://github.com/Gus1403/subswitch) for switching between your own Claude and Codex accounts.

## Mac and iPhone apps

Free native apps for your own Forge: download the Mac app from [Releases](https://github.com/Gus1403/forge/releases)
(it updates itself), join the iPhone beta on TestFlight, or build both from [`apps/apple`](apps/apple). Install,
pairing, updates and building with your own Apple account: [docs/apps.md](docs/apps.md).

## License

MIT. See [LICENSE](LICENSE).
