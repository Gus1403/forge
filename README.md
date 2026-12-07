# Forge

Forge is a board for the Claude Code and Codex sessions running on your machines. Every session is a card: you see which
ones are working, which finished, and which need you. You read and answer each one as a conversation (or open its live
terminal), start new ones, and get their questions in one inbox ordered by what matters most. It is one Node.js server
with a web app and a `forge` command line; the sessions themselves run in `tmux`, so they keep going when you close the
page.

![The Forge board: threads by folder on the left, the decisions waiting for you on the right](docs/images/board.png)

## Requirements

- Linux or macOS with **Node.js 22** or newer, **tmux**, **Python 3** and a C/C++ build toolchain (Forge's terminal
  bridge, `node-pty`, compiles on install).
  - Ubuntu/Debian: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs tmux python3 build-essential git`
  - macOS: `xcode-select --install`, then `brew install node@22 tmux`
- At least one agent CLI, installed and **logged in once**:
  - Claude Code: `npm install -g @anthropic-ai/claude-code`, then run `claude` and log in.
  - Codex: `npm install -g @openai/codex`, then run `codex login`.

  (With Node.js from NodeSource, `npm install -g` needs `sudo`.)

## Install

### 1. Install subswitch (recommended)

[subswitch](https://github.com/Gus1403/subswitch) picks which of your own Claude and Codex accounts each new session
uses and moves a session to another account before one runs out. Forge shows those accounts and works with it. With a
single account Forge also runs without it; install it now if you have, or will have, more than one subscription.
Log in to your agent CLIs **before** installing it:

```sh
git clone https://github.com/Gus1403/subswitch.git
cd subswitch && ./install.sh && cd ..
```

### 2. Install Forge

```sh
git clone https://github.com/Gus1403/forge.git
cd forge
./install.sh
```

The installer checks the requirements (and tells you what is missing), installs the packages, builds the web app,
writes a first config to `~/.config/forja/config.json` if you have none, links the `forge` command into
`~/.local/bin`, and runs Forge as a systemd user service. It is safe to run again; it never replaces a config you
changed. Without systemd (macOS, containers) it tells you the one command to start Forge yourself:

```sh
FORJA_ALLOW_NO_AUTH=1 npm start
```

Open **http://127.0.0.1:4780**.

## Quick start (5 minutes)

1. Open http://127.0.0.1:4780 and choose **New chat**.
2. Pick the agent (Claude Code or Codex) and the model, write what you want done, and send. Forge starts the session in
   tmux, shows its replies as a conversation, and moves its card to **For you** when it finishes or asks you something.
3. Answer from the thread, or open its **Terminal** tab to type into the session directly.
4. Sessions you start yourself in tmux (`tmux new -s my-task`, then `claude`) appear on the board too.
5. From a terminal: `forge thread list`, `forge thread new "Write the release notes"`, `forge thread send <name> "…"`.
   `forge help` lists everything, including `forge ask`, which a session uses to put a decision in your inbox.

The first config is local only: it listens on 127.0.0.1 and has no login (`auth.mode: "none"`, allowed only with
`FORJA_ALLOW_NO_AUTH=1`). Boards, folders, agents, models and account homes are all in that file; see
[config.example.json](config.example.json) and the [API and config reference](docs/ref-api.md).

## Use it from your phone or another computer

Forge only ever listens on loopback; you reach it through something in front of it.

- **Another computer you own:** an SSH tunnel is enough, with the local config:
  `ssh -L 4780:127.0.0.1:4780 your-server`, then open http://127.0.0.1:4780 there.
- **Your phone, anywhere:** put Forge behind [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
  with a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) application on its
  hostname, and set `auth.mode` to `"cloudflare-access"` with your `teamDomain`, the application's `audience` tag and
  the emails allowed in `allowEmails` (as in `config.example.json`), then `systemctl --user restart forge.service`.
  On the phone, open the hostname, log in, and add it to the home screen; push notifications work from there.

  <img src="docs/images/board-phone.png" alt="Forge on a phone" width="260">
- **Mac and iPhone apps:** see below; they need the Cloudflare setup above plus a device host.

## Mac and iPhone apps

Free native apps for your own Forge: download the Mac app from [Releases](https://github.com/Gus1403/forge/releases)
(it updates itself), join the iPhone beta on TestFlight, or build both from [`apps/apple`](apps/apple). Install,
pairing, updates and building with your own Apple account: [docs/apps.md](docs/apps.md).

## Add-ons

Organization-specific behaviour (custom boards, question channels such as a chat notifier, external pages, labels)
lives in an optional local add-on loaded with `addons.path`; see [the add-on contract](docs/ref-addons.md).

## Troubleshooting

| You see | What to do |
|---|---|
| `install.sh` lists missing tools | Install them with the command it prints, then run it again. |
| `npm ci` fails building `node-pty` | Install the build tools: `sudo apt-get install -y build-essential` (Linux) or `xcode-select --install` (macOS). |
| "This agent isn't set up on this machine yet", `no account home` or `not logged in` | Log in once in a terminal: `claude` (then log in) or `codex login`. Forge looks for account homes matching `homesGlob` (`~/.claude*`, `~/.codex*`). |
| New sessions fail but `claude`/`codex` work in your shell | The service starts agents with the PATH it was installed with. Run `./install.sh` again from a shell where `which claude` works. |
| The page says "Forge server running" without the board | The web app was not built: `npm run build`. |
| `Unauthenticated mode requires FORJA_ALLOW_NO_AUTH=1` | Start with `FORJA_ALLOW_NO_AUTH=1`, or configure Cloudflare Access. |
| `agent socket already in use` | Another Forge is running for this user: `systemctl --user stop forge.service`, or stop the other `npm start`. |
| Anything else | `journalctl --user -u forge.service -n 100` (service) or the terminal running `npm start`. |

## Development

```sh
npm --prefix e2e ci   # browser tests, once
npm run check         # typecheck, server tests, web verify and the e2e battery
```

How the pieces fit: [docs/how-forge-works.md](docs/how-forge-works.md).

## License

MIT. See [LICENSE](LICENSE).
