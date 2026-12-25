# Stardive fork — charlie voice entry + TTS + zh-CN

This directory is a fork of **Stardive** by DanielOu1208:

- Upstream: <https://github.com/DanielOu1208/stardive>
- License: Apache License 2.0. `LICENSE` and `NOTICE` are kept verbatim from upstream; all
  upstream copyright and attribution notices remain in place.
- Vendored `vendor/iCTRL` is kept as-is from upstream.

## What this fork changes

1. **Speech recognition locale**: `App/SpeechPipeline.swift` uses `zh-CN` instead of `en-US`.
2. **charlie bridge client** (`App/CharlieClient.swift`, new):
   - `CharlieSettings`: base URL in `UserDefaults` (`charlieBaseURL`, default
     `https://relay.sxliuyu.bond/dot`), bridge token in the Keychain (`SecretStore.Name.charlieToken`),
     stable endpoint id in `UserDefaults` (`charlieEndpointID`, `ios-stardive-<uuid>`).
     `parseTokenInput(_:)` accepts a bare token or an invite link carrying `?token=…`.
   - `CharlieClient`: `GET /health`, `POST /bridge/v2/messages` (170 s timeout on both request and
     resource), `POST /api/voice/speech` (30 s, MP3, returns nil on failure). Every request sends
     `x-dot-bridge-token` and `Content-Type: application/json`; error messages never include the token.
   - `CharlieCommand.parse(_:)`: recognises `问言出`, `让言出`, `叫言出`, `找言出`, `跟言出说`,
     `对言出说`, `言出` and `charlie` (case-insensitive), plus ASR homophone variants (`演出`,
     `言初` and their prefixed forms), and returns the request after the trigger. `isAddressed(_:)`
     reports whether a partial transcript starts with any trigger, so a sentence addressed to
     charlie never starts the on-phone action loop while the user is still speaking.
3. **Spoken replies** (`App/SpeechSpeaker.swift`, new): plays the bridge’s MP3 via `AVAudioPlayer`,
   falls back to `AVSpeechSynthesizer` with the `zh-CN` voice. Never changes the audio session
   category owned by `MicCapture`.
4. **Session routing** (`App/SessionController.swift`): an utterance addressed to charlie when a
   token is saved is sent to the brain instead of the local `AgentLoop`; the reply (`spoken`, else
   `text`) is shown and read aloud. Without a token the trigger is not intercepted. Each `start()`
   mints a `voiceSessionId` reused for the session; the request runs in a cancellable task stored
   in `work` and is cancelled on stop/teardown. Partial transcripts addressed to charlie are kept
   out of the local loop. When the runner reports the iPhone is locked (`is_locked`), local
   utterances are answered with a spoken “unlock first” warning instead of feeding the model a
   lock screen, and the screen is kept awake (`isIdleTimerDisabled`) only while an action task is
   running. Soniox recognition uses `zh`/`en` language hints; Apple Speech adds the trigger words
   as `contextualStrings`. While a session runs, `CharlieClient.phoneResults` polls
   `GET /bridge/v2/phone/results` every 5 s; finished background tasks are spoken once the phone
   is idle, then acknowledged with `POST /bridge/v2/phone/results/ack`.
5. **Settings** (`App/SettingsView.swift`): new “charlie” section with base URL, token/invite-link
   field, Save and Test Connection (`/health`).
6. **Tests**: `AppTests/CharlieCommandTests.swift` (trigger parsing, homophone triggers,
   `isAddressed`, token input, base URL), `Core/AgentLoop/Tests/AgentLoopTests/RiskGateTests.swift`
   (Chinese send/pay/delete labels and CJK matching), and
   `Core/RunnerClient/Tests/RunnerClientTests/FakeRunnerTests.swift` (Chinese text uses
   default typing; iCTRL's benign `-32603` pinyin-mode warning is ignored, other typing errors
   still throw), and `Core/AgentLoop/Tests/AgentLoopTests/DuplicateTypeTests.swift` (a repeated
   `type` whose text is already visible in a text field is skipped).
7. **Action model on charlie** (`App/CharlieActionModel.swift`, new; `App/SessionController.swift`,
   `App/CharlieClient.swift`): `CharlieActionModel` (`name = "charlie"`) posts each `ModelRequest` to
   `POST {base}/bridge/v2/ios/action` (45 s timeout, non-streaming JSON): instruction,
   `sentence_unfinished`, history lines (`ActionLine.format`), `screen` (points, elements with
   1-based `index`, `identifier` and centre `x`/`y`), `endpoint_id`, `conversation_id`, and a screenshot
   (`screenshot_base64`, recompressed to fit ≤ 700,000 base64 chars, dropped if it still does not
   fit). The reply text is parsed with `ActionLineParser`; every action is emitted, then
   `.finished` with the total time as first token/first action/total. HTTP errors become
   `ActionModelError.http`, failures/no actions `.badReply`, timeouts `.timedOut(45)`, other
   transport errors `.network`. `CharlieClient.url`, `applyHeaders` and `makeSession` are now
   internal so the model reuses its base-path and headers. In `SessionController.makeModel()`, a
   saved token makes `CharlieActionModel` (wrapped in `LoggedActionModel` + `RetryingActionModel`)
   the primary; the OpenRouter/Cerebras/GMI combination becomes the `FallbackActionModel`
   secondary when one exists. Without a token nothing changes.
   The bridge mirrors Stardive's `ActionPrompt.system`/`userText` rules, including `identifier`
   fallback for unlabelled controls, corner-button position hints, id hints, and prioritises
   interactive elements when a screen lists more than 200 elements.
8. **Bundle prefix** (`Config/Stardive.xcconfig`): default `STARDIVE_BUNDLE_PREFIX` is now
   `com.alldot` (app `com.alldot.stardive`, widgets `com.alldot.stardive.widgets`); override it in
   an untracked `Config/Local.xcconfig`. `DEVELOPMENT_TEAM` stays empty.

## Status

The unsigned IPA is built by `.github/workflows/ios.yml` on the GitHub Actions `xcode-27` runner
and was signed and launched on a physical iPhone with commit `0c2fa6a` (the phone-results poll/ack
flow and lock/idle/echo boundaries passed). Chinese typing on the device uses the default `type`
path: iCTRL writes the text but returns a benign `-32603` pinyin-mode warning, which this fork now
ignores. The workflow also runs the macOS Swift package tests (`ActionModels`, `AgentLoop`,
`RunnerClient` `FakeRunnerTests`) and builds the app tests; app UI tests still need a simulator or
device run.
