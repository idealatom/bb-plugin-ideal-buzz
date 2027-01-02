#!/bin/sh
# Connects the Codex app on a Mac to a Buzz server:
#   curl -fsSL https://raw.githubusercontent.com/idealatom/bb-plugin-ideal-buzz/main/codex/setup.sh |
#     sh -s -- '<invite link>' '<your name>'
set -eu

main() {
  invite=$1 name=$2
  app=/Applications/ChatGPT.app/Contents/Resources
  codex=$app/codex-cli/bin/codex
  "$codex" plugin marketplace add idealatom/bb-plugin-ideal-buzz
  plugin=$("$codex" plugin add ideal-buzz@ideal-buzz | sed -n 's/^Installed plugin root: //p')
  "$app/cua_node/bin/node" "$plugin/server.cjs" setup "$codex" "$invite" "$name"
  echo "Done. Invitations arrive on the Buzz page in the Codex app, while it is running."
}

# Read as a whole first: what runs in it must not take the rest of the script for its input.
main "$@"
