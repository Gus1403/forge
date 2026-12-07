#!/usr/bin/env bash
# Install Forge for the current user: check the requirements, install the packages, build the web app, write a first
# config, link the `forge` command and run the server as a systemd user service on http://127.0.0.1:4780.
# Rerunning is safe: it never replaces an existing config, link or unit you changed.
#   ./install.sh               install and start the service
#   ./install.sh --no-service  install only; start it yourself with: FORJA_ALLOW_NO_AUTH=1 npm start
set -euo pipefail

repo="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
service=1
for arg in "$@"; do
  case "$arg" in
    --no-service) service=0 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

info() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
missing=()
need() { command -v "$1" >/dev/null 2>&1 || missing+=("$2"); }

info 'Checking requirements'
need node 'Node.js 22 or newer (https://nodejs.org, or: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs)'
need npm 'npm (comes with Node.js)'
need tmux 'tmux (sudo apt-get install -y tmux, or: brew install tmux)'
need make 'build tools for node-pty (sudo apt-get install -y build-essential, or on macOS: xcode-select --install)'
need g++ 'a C++ compiler for node-pty (sudo apt-get install -y build-essential, or on macOS: xcode-select --install)'
need python3 'Python 3 (sudo apt-get install -y python3)'
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  (( major >= 22 )) || missing+=("Node.js 22 or newer (found $(node -v))")
fi
if (( ${#missing[@]} )); then
  printf 'Install these first, then run ./install.sh again:\n' >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi
agents=()
command -v claude >/dev/null 2>&1 && agents+=(claude)
command -v codex >/dev/null 2>&1 && agents+=(codex)
if (( ${#agents[@]} == 0 )); then
  warn 'neither Claude Code (claude) nor Codex (codex) is on PATH. Forge runs them; install at least one:'
  warn '  npm install -g @anthropic-ai/claude-code    then run: claude    (log in once)'
  warn '  npm install -g @openai/codex                then run: codex login'
fi

info 'Installing packages (server, web)'
npm --prefix "$repo/server" ci --no-audit --no-fund
npm --prefix "$repo/web" ci --no-audit --no-fund
info 'Building the web app'
npm --prefix "$repo/web" run build

config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/forja"
config="${FORJA_CONFIG:-$config_dir/config.json}"
if [[ -e "$config" ]]; then
  info "Keeping your config: $config"
else
  info "Writing a first config: $config (local only, no login, listens on 127.0.0.1:4780)"
  mkdir -p "$(dirname "$config")"
  node -e '
    const fs = require("fs");
    const [example, target] = process.argv.slice(1);
    const config = JSON.parse(fs.readFileSync(example, "utf8"));
    config.auth = { mode: "none" };
    fs.writeFileSync(target, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  ' "$repo/config.example.json" "$config"
fi

bin_dir="$HOME/.local/bin"
mkdir -p "$bin_dir"
if [[ -L "$bin_dir/forge" && "$(readlink "$bin_dir/forge")" == "$repo/cli/forge" ]]; then :
elif [[ -e "$bin_dir/forge" || -L "$bin_dir/forge" ]]; then warn "not replacing existing $bin_dir/forge"
else ln -s "$repo/cli/forge" "$bin_dir/forge"; info "Linked the forge command: $bin_dir/forge"
fi
case ":$PATH:" in *":$bin_dir:"*) ;; *) warn "add $bin_dir to your PATH to use the forge command" ;; esac

if (( service == 0 )); then
  info 'Done. Start Forge with:'
  printf '  cd %q && FORJA_ALLOW_NO_AUTH=1 npm start\n' "$repo"
  printf '  then open http://127.0.0.1:4780\n'
  exit 0
fi

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
  warn 'no systemd user session here, so Forge was not installed as a service. Start it yourself:'
  printf '  cd %q && FORJA_ALLOW_NO_AUTH=1 npm start\n' "$repo"
  exit 0
fi

# Agents start inside tmux with the server's PATH, so the service gets the PATH this shell uses to find them.
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$unit_dir/forge.service"
mkdir -p "$unit_dir"
tsx="$repo/server/node_modules/.bin/tsx"
want="[Unit]
Description=Forge board for Claude Code and Codex sessions
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$repo
Environment=PATH=$bin_dir:$PATH
Environment=FORJA_ALLOW_NO_AUTH=1
Environment=FORJA_CONFIG=$config
ExecStart=$tsx $repo/server/src/main.ts
Restart=on-failure

[Install]
WantedBy=default.target
"
[[ -x "$tsx" ]] || { printf 'tsx was not installed in server/node_modules\n' >&2; exit 1; }
if [[ -e "$unit" ]] && ! grep -q '^Description=Forge board for Claude Code and Codex sessions$' "$unit"; then
  warn "not replacing $unit (not written by this installer)"
else
  printf '%s' "$want" > "$unit"
  systemctl --user daemon-reload
  systemctl --user enable --now forge.service >/dev/null
  systemctl --user restart forge.service
fi
port="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).listen?.port || 4780' "$config")"
answers() { node -e 'fetch("http://127.0.0.1:" + process.argv[1] + "/").then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$port"; }
for _ in $(seq 1 30); do answers && break; sleep 1; done
if answers; then
  info "Forge is running: http://127.0.0.1:$port"
else
  warn 'Forge did not answer yet. See: journalctl --user -u forge.service -n 50'
  exit 1
fi
if command -v loginctl >/dev/null 2>&1 && [[ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]]; then
  printf 'To keep Forge running after you log out: sudo loginctl enable-linger %s\n' "$(id -un)"
fi
