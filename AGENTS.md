# Forge contributor guide

Forge is a Node.js server, TypeScript shared code, a Vite/React web app, a CLI, and browser tests. `docs/ref-api.md` is the API reference and `docs/ref-addons.md` is the extension contract.

Work in a separate branch or worktree. Run `npm run check` before proposing a change. For UI changes, inspect desktop and 390 px phone screenshots. Keep tests on private tmux sockets and wait for ports 4790 and 4791 before running e2e.

Keep organization, customer, host, account and personal data out of source, tests, docs and commit history. Use invented fixtures. Keep machine settings in local config and private add-ons. Commit messages describe the code only; never names, customers or private context.
