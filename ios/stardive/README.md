# <a name="stardive"></a>![Stardive](docs/images/horizon.jpg)

<p align="center">
  <strong>Tell your iPhone what to do, and watch&nbsp;it&nbsp;happen.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-blue?style=flat" alt="Apache 2.0 license"></a>
  <a href="#getting-started"><img src="https://img.shields.io/badge/iOS-27%2B-555?style=flat" alt="iOS 27 or newer"></a>
  <a href="#getting-started"><img src="https://img.shields.io/badge/status-experimental-555?style=flat" alt="Experimental"></a>
</p>

<p align="center">
  <a href="#download-ipas">Download IPAs</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="#models">Models</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#privacy-and-safety">Privacy</a>
</p>

Stardive is a voice agent that runs on your iPhone. Tell it what you want to do and it taps, types and swipes across apps. The Dynamic Island shows what it heard and what it's doing.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <a href="docs/images/calculator.mp4"><img src="docs/images/calculator.gif" width="100%" alt="Watch Stardive calculate five times five with sound"></a>
      <br><strong>Calculator</strong><br>
      Multiplies 5 by 5 and shows 25.
    </td>
    <td width="33%" align="center" valign="top">
      <a href="docs/images/translate.mp4"><img src="docs/images/translate.gif" width="100%" alt="Watch Stardive use Google Translate with sound"></a>
      <br><strong>Google Translate</strong><br>
      Translates “hello” into Japanese.
    </td>
    <td width="33%" align="center" valign="top">
      <a href="docs/images/chatgpt.mp4"><img src="docs/images/chatgpt.gif" width="100%" alt="Watch Stardive open ChatGPT and draft a question with sound"></a>
      <br><strong>ChatGPT</strong><br>
      Drafts a question about the fastest car sold in Canada.
    </td>
  </tr>
</table>

<p align="center">
  Select a clip for sound ·
  <a href="https://x.com/imnotchalk/status/2133065780858343562">Full demo on X (36s)</a>
</p>

## Features

- **Starts before you finish.** With live transcription, a turn can begin two words into your sentence. Safe steps, like opening an app, run at once; typing and anything risky wait for the whole sentence.
- **Fast.** On an iPhone 15 Pro Max, the first action arrived 0.3 to 0.5 seconds after the model was asked.
- **Acts as the answer streams.** The model replies in plain action lines that run as they arrive, and consecutive taps reach the phone in one request.
- **Interruptible.** Speak to change course. Once transcribed, "stop", "home" and "scroll down" run without calling the action model.
- **A countdown for risky actions.** By default, Stardive gives you three seconds to cancel when it detects a send, post, payment or deletion.
- **Dynamic Island.** What it heard, what it's doing, and a Stop button.
- **No Stardive account.** Your provider keys stay in the iPhone Keychain.

## Getting started

### Download IPAs

To skip compiling, download **both** files from the [latest release](https://github.com/DanielOu1208/stardive/releases/latest):

- [Stardive.ipa](https://github.com/DanielOu1208/stardive/releases/latest/download/Stardive.ipa) is the voice app.
- [iCTRLUITests-Runner.ipa](https://github.com/DanielOu1208/stardive/releases/latest/download/iCTRLUITests-Runner.ipa) reads the screen and performs taps, typing and swipes.

Verify the [checksums](https://github.com/DanielOu1208/stardive/releases/latest/download/SHA256SUMS), then **sign both IPAs with your own Apple account**. The [installation guide](https://github.com/DanielOu1208/stardive/releases/latest/download/INSTALL.md) uses a Mac with Xcode 27 to prepare an iPhone running iOS 27 or later. Windows and Linux setup hasn't been verified.

**Upgrading from beta 1?** Update both apps and relaunch the runner. The typing fix requires the new runner even if the old one still connects.

### Build from source

To build and sign Stardive yourself, you need:

- **A Mac with Xcode 27,** signed in with your Apple ID under Xcode → Settings → Accounts.
- **An iPhone on iOS 27** with Developer Mode on (Settings → Privacy & Security → Developer Mode), connected by cable, unlocked and trusting the Mac. Open Xcode → Window → Devices and Simulators once so Xcode prepares it for development.
- **[XcodeGen](https://github.com/yonaskolb/XcodeGen) and `iproxy`:** `brew install xcodegen libusbmuxd`. The scripts use the Python 3 that comes with Xcode, with no extra packages.
- **An [OpenRouter key](https://openrouter.ai/settings/keys)** for actions and optionally voice input. A [Soniox key](https://console.soniox.com/) is optional. Provider charges apply.

Then:

1. **Get the code.**

   ```sh
   git clone https://github.com/DanielOu1208/stardive.git
   cd stardive
   ```

2. **Install and start the runner,** the on-phone service that performs the touches. Find your connected iPhone's **UDID**. The default `Identifier` column shows a CoreDevice UUID that `iproxy` can't use.

   ```sh
   xcrun devicectl list devices --filter "connectionProperties.transportType == 'wired'" \
     --hide-default-columns --columns Name UDID
   ```

   Replace `<udid>` with your iPhone's UDID and `com.yourname` with your own bundle prefix. Keep using this terminal through step 4. The build finds your signing team in the keychain and downloads about 215 MB the first time.

   ```sh
   export STARDIVE_DEVICE='<udid>'
   cd vendor/iCTRL
   ICTRL_BUNDLE_PREFIX=com.yourname.stardive make ipa
   xcrun devicectl device install app --device "$STARDIVE_DEVICE" iCTRLUITests-Runner.ipa
   xcrun devicectl device process launch --device "$STARDIVE_DEVICE" com.yourname.stardive.ictrl.uitests.xctrunner
   cd ../..
   ```

   On the phone, allow its notifications, and Local Network if asked. If iOS says the developer is untrusted, trust it under Settings → General → VPN & Device Management and launch again.

3. **Connect your Mac to the runner.** Forward the runner port (8200) and the app port (8201) over USB, then pair. Long-press the "Authorization Request" notification on the phone and choose Allow if the fingerprint matches the one in your terminal.

   ```sh
   iproxy -s 127.0.0.1 -u "$STARDIVE_DEVICE" 8200:8200 8201:8201 &
   python3 vendor/iCTRL/Scripts/ictrl_rpc.py --host 127.0.0.1:8200 pair --name my-mac
   ```

   If pairing reports `Connection reset by peer`, check that the runner is running and that `STARDIVE_DEVICE` holds the UDID from step 2. Stop any old `iproxy` jobs on these ports before restarting the forward. Even before pairing, `curl --max-time 5 http://127.0.0.1:8200/whoami` should return a `device_id`.

4. **Sign and install the app.** In `Config/Local.xcconfig`, set `STARDIVE_BUNDLE_PREFIX` to your prefix and `DEVELOPMENT_TEAM` to the team the runner build found.

   ```sh
   cp Config/Local.xcconfig.example Config/Local.xcconfig
   grep DEVELOPMENT_TEAM vendor/iCTRL/Config/Local.xcconfig    # your team
   tools/run_on_phone.sh
   ```

5. **Add your keys on the iPhone.** Open Stardive, tap the Settings gear, then choose **OpenRouter** under **API Keys**. Paste your key, optionally tap **Test Connection**, then tap **Save Key**. Repeat for **Soniox** if you use it. A connection test checks the key with the provider, not your balance or access to a particular model.

   Keys stay in this iPhone’s Keychain. Use **Replace Key** to test a new key before saving it. **Remove Key** deletes the local copy without revoking it at the provider. For debug builds, `tools/push_keys.sh` still accepts `OPENROUTER_API_KEY` and `SONIOX_API_KEY` from your Mac's environment.

6. **Talk.** Choose your [models](#models), close Settings and tap **Talk**. Allow microphone access and approve the app's own pairing request from the runner, then leave the app and speak.

The runner stops when the phone restarts; start it again with the `launch` command from step 2. If the Dynamic Island stays empty, turn on Live Activities under Settings → Apps → Stardive.

## Models

Choose **Actions** and **Voice input** independently in Settings or on the main screen before tapping **Talk**. Stop a session to switch. Stardive remembers both choices on this phone.

**Actions** decides what to tap, type or swipe. With OpenRouter, **Automatic** tries DeepSeek V4.1 Flash, then GPT-6.1 Terra if the first model fails before acting. Tap **Actions** to choose a specific model instead. Search by model or provider and tap a star to pin a favorite.

The picker refreshes OpenRouter's public catalog when opened. Pull down to refresh manually. It shows chat models that accept text and screenshots and return text. Models outside **Recommended** may not follow Stardive's action format or tap accurately. Prices are base input and output rates in US dollars per million tokens, not quotes. Image fees and provider rates can differ. If the catalog is offline, Stardive keeps the last successful list.

**Routing** defaults to **Recommended** unless you already chose a route. DeepSeek tries `modal/fast`, `fireworks/ultrafast`, then `particle-ai/us/fast`. Terra tries `openai/fast`, then `openai`. Other models prefer low latency. Fast tiers can cost more than the catalog's base price.

You can instead choose **Ultra Fast** (ultrafast first, then priority and standard, sorted by latency within each tier), **Fastest response** (lowest latency), **Fastest generation** (highest token throughput), or **Cheapest**. A fast first token doesn't guarantee a fast first tap.

**Provider** lists the selected model's OpenRouter endpoints and prices. Choose one to override routing for that model, or choose **Use routing preference** to reset it. **Reasoning** shows the effort levels the model advertises, with **Off** only when supported. Leave it at the model default to send no override. Lower effort can reduce delay but may affect accuracy. Automatic keeps its own settings for DeepSeek and never passes its provider or effort to the Terra fallback.

| Voice input | When Stardive gets the words |
|---|---|
| Automatic | Streams through Soniox when its key is present, otherwise uses Apple Speech. |
| Soniox Realtime or Apple Speech | As you speak. Apple uses on-device recognition when available. |
| OpenRouter: Scribe v3 Live or Scribe v2 Realtime | As you speak. Requires [Realtime alpha access](https://openrouter.ai/docs/guides/overview/multimodal/realtime). Billing includes silence while connected. |
| OpenRouter: Whisper v3 Turbo, GPT-4o Mini Transcribe, Nova-3 or Scribe v2 | After a pause. Stardive sends a [recorded command](https://openrouter.ai/docs/guides/overview/multimodal/stt) for transcription. Continuous audio over 30 seconds stops the session instead of executing a fragment. |

After-pause models don't start early. A spoken “stop” must also be transcribed, so use **Stop** or **Cancel** in the Dynamic Island when timing matters.

## How it works

The speech recognizer turns your voice into instructions. The loop reads the screen through the runner (a screenshot and a numbered list of what's on it), and a vision model answers with action lines such as `tap 12`, `type "hello"` or `open "Maps"`. The action presets live in [`Presets.swift`](Core/ActionModels/Sources/ActionModels/Presets.swift).

For a simple request like “Open X and create a new post” or “Open the composer” while in X, Stardive looks for one **Compose post** button instead of guessing screen coordinates. If the target is unclear, it refreshes once. It respects your countdown setting, checks that the editor opened and stops there. It never taps **Post** for this request.

Single taps and grouped taps use the same fast runner method. Stardive groups taps only while the layout can still be trusted, such as on a keypad. For screens at least two seconds old it rechecks the targets before tapping. If two nearby coordinate taps leave the controls unchanged outside a keyboard or keypad, Stardive stops before a third attempt.

After stopping Talk, open **Settings → Diagnostics → Recent taps** to inspect up to 20 tap attempts, newest first. Each entry shows the target, coordinates and age of the screen Stardive used. This list stays in memory and can be cleared. A tap attempt is not proof that the app responded.

| Folder | What's in it |
|---|---|
| [`App/`](App), [`Widgets/`](Widgets) | The iPhone app and its Live Activity |
| [`Core/AgentLoop/`](Core/AgentLoop) | The turn logic: early start, interruption, the risk check |
| [`Core/ActionModels/`](Core/ActionModels) | The prompt, the streaming parser and the model presets |
| [`Core/RunnerClient/`](Core/RunnerClient) | The encrypted connection to the runner |
| [`Core/SonioxSpeech/`](Core/SonioxSpeech) | Soniox and OpenRouter speech recognition |
| [`tools/`](tools) | Scripts for running tasks and timing them from a Mac |
| [`vendor/iCTRL/`](vendor/iCTRL) | The on-phone runner |

Each package has its own tests, which run on the Mac without a phone: `cd Core/AgentLoop && swift test`.

## Privacy and safety

- **A model decides the taps.** It can do anything you can do by touching the phone, it makes mistakes, and text on screen can mislead it. The countdown is a check on control names, not a guarantee. Don't leave it unattended.
- **Skip action countdowns** is off by default. In Settings → Safety, accepting the warning removes the cancellation window for all actions, including Return and actions flagged by the model. This applies to future Talk sessions until you turn it off. Stop still interrupts ongoing work, but it cannot undo an action.
- **What leaves the phone:** the selected speech service receives your audio (Soniox, Apple when not on-device, or the transcription provider through OpenRouter). The action model receives the transcript, a screenshot and on-screen text. There is no Stardive server.
- **The runner** gives full control of the phone to whoever holds a paired key. Approve only the pairing requests you started.

## Known limits

- The runner is started from a Mac, and iOS shows an "Automation Running" banner and dims the screen while it's active.
- Everything it hears is an instruction, so people talking nearby will interrupt it.
- No sound cues yet, and a locked phone isn't handled.

## License

Stardive's source code uses the [Apache License 2.0](LICENSE). Touch input and screen reading on the phone are provided by [iCTRL](https://github.com/OpenMinis/iCTRL) by OpenMinis, also Apache 2.0, included in `vendor/iCTRL` with changes for grouped taps and text entry; see [`vendor/VENDORED.md`](vendor/VENDORED.md). Stardive isn't affiliated with or endorsed by OpenAI.
