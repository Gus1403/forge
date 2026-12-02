#!/bin/sh
# Forge hooks.pickAccount contract: $1 is an agent id. Print one absolute
# account home path and exit 0, or exit 1 so Forge uses its first configured home.
# These pointer files select future launches; reading them does not switch accounts.
case "$1" in
  claude) source_file="$HOME/.config/subswitch/claude-current" ;;
  codex) source_file="$HOME/.config/subswitch/codex-current" ;;
  *) exit 1 ;;
esac
[ -r "$source_file" ] || exit 1
IFS= read -r home < "$source_file" || [ -n "$home" ] || exit 1
case "$home" in /*) [ -d "$home" ] || exit 1 ;; *) exit 1 ;; esac
printf '%s\n' "$home"
