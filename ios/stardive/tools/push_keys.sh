#!/bin/zsh
# Hand the API keys in the environment to the app on the phone, which stores them in its
# Keychain. Needs a debug build of Stardive running and its port forwarded:
#   iproxy 8201:8201
# Prints which keys the app now holds, never their values.
source "${0:A:h}/dev-keys.sh"
python3 -I - <<'PY'
import json, os, urllib.request

names = {"openrouter": "OPENROUTER_API_KEY", "soniox": "SONIOX_API_KEY",
         "cerebras": "CEREBRAS_API_KEY", "gmi": "GMI_API_KEY"}
keys = {name: os.environ[variable] for name, variable in names.items() if os.environ.get(variable)}
request = urllib.request.Request("http://127.0.0.1:8201/secrets", data=json.dumps(keys).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
if not keys:
    raise SystemExit("no keys in the environment: set OPENROUTER_API_KEY (SONIOX_API_KEY is optional)")
try:
    with urllib.request.urlopen(request, timeout=10) as response:
        stored = json.load(response).get("secrets", {})
except OSError:
    raise SystemExit("Stardive is not answering on 127.0.0.1:8201: is the app open on the phone, "
                     "and is `iproxy 8201:8201` running?")
print("stored on the phone:", ", ".join(sorted(name for name, present in stored.items() if present)) or "nothing")
PY
