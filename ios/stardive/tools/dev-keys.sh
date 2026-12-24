#!/bin/zsh
# Source this to load the API keys the tools and live tests read, without printing them:
#   source tools/dev-keys.sh
#
#   OPENROUTER_API_KEY  the action models (DeepSeek, with Terra as fallback)
#   SONIOX_API_KEY      speech recognition
#   CEREBRAS_API_KEY    } the models used when there is no OpenRouter key
#   GMI_API_KEY         }
#
# Keys already in the environment are kept. To load them from somewhere of your own (a
# password manager, the Keychain), write the exports in tools/dev-keys.local.sh, which is not
# tracked. Never put a key in a tracked file.

if [[ -f "${0:A:h}/dev-keys.local.sh" ]]; then
  source "${0:A:h}/dev-keys.local.sh"
fi

for sd_key in OPENROUTER_API_KEY SONIOX_API_KEY; do
  if [[ -z "${(P)sd_key:-}" ]]; then
    echo "tools/dev-keys.sh: $sd_key is not set" >&2
  fi
done
unset sd_key
