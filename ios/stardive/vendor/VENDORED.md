# Vendored code

| Path | Upstream | Commit | Licence |
|---|---|---|---|
| `iCTRL/` | https://github.com/OpenMinis/iCTRL | `bd053710b614963fe9dfd50862b596ec791bc7f6` (2026-11-12) | Apache-2.0 |

`iCTRL/` is a copy at that commit with the changes described below. It provides the
on-phone runner (taps, typing, swipes, screenshots, element list) that Stardive drives.
iCTRL is the work of the OpenMinis authors; its licence is in `iCTRL/LICENSE` and its own
third-party notes are in `iCTRL/NOTICE.md`. Both are kept unchanged.

Each file we changed says so in its first line, as the Apache licence asks, and nothing else
in the directory differs from upstream. To check:

```bash
git clone https://github.com/OpenMinis/iCTRL /tmp/iCTRL
git -C /tmp/iCTRL checkout bd053710b614963fe9dfd50862b596ec791bc7f6
diff -ru -x .git /tmp/iCTRL vendor/iCTRL
```

## `tap_points`

A new RPC method, `tap_points {points: [[x, y], …], gap?}`, taps one or more points in order as
a single synthesized touch record and does nothing else.

iCTRL's own `tap` reads the screen around every touch: a capture to compare with the caller's
last read, a walk of the whole accessibility tree to name what is under the point, checks for
a system alert, and several queries for the app in front. On an iPhone 15 Pro Max (iOS 27.0)
that made one tap take about 585 ms from a Mac over USB, against about 285 ms for the bare
touch, and each tap was its own round trip. Stardive reads the screen itself before and after,
so it sends bare taps, and sends the consecutive taps of one model reply together: five taps
took 438 ms in one `tap_points` call against about 2.9 s as five `tap` calls.

What `tap_points` gives up: the `hit` description of what was tapped, the refusal to tap
beside the buttons of a system alert, and the settle report. `tap` is unchanged for callers
that want them. Stardive's client falls back to `tap` when a runner has no `tap_points`.

Touched files (the new code is marked "Stardive addition"):

- `iCTRLUITests/ActionHandler.swift`: `dispatch` routes the method; `tapPoints(_:)`; the list of known methods.
- `iCTRLUITests/FastActionHandler.swift`: `noteTap(at:)`, so the last of these taps counts as "the last tap".
  iCTRL's `type` taps there again when a field drops focus on the first key; without it, typing after
  a `tap_points` tap failed in Google Translate with "no recent tap to focus it again".
- `iCTRLUITests/iCTRLUITests.swift`: the method runs on the main thread, like every touch.
- `iCTRLKit/JSONRPCServer.swift`: counted as a method that changes the screen.
- `iCTRLKit/RPCMethod.swift`: its entry in the published schema.

## `type` without the append warning

Stardive sends `check_existing: false` on text entry. The focused-field query used only
for `append_warning` can stall the X composer until iOS terminates it. Stardive ignores
that warning and does not need the query. The normal keyboard checks, on-screen keyboard
fallback, `clear` and `submit` are unchanged.

`iCTRLKit/RPCMethod.swift` advertises the option, `iCTRLUITests/ActionCommand.swift`
defaults it to true, and `iCTRLUITests/ActionHandler.swift` gates the lookup. Update both
Stardive and the runner: older runners ignore the option and still perform the query.

## Signed builds

Xcode can select a provisioning profile that disappears before it gets embedded in the
app. When Xcode reports a missing `.mobileprovision` input in `Provisioning Profiles/`,
the `Makefile` uses `Scripts/xcodebuild-signed.sh` to retry the signed build once so Xcode
can select the current profile. The retry uses the same arguments and keeps both attempts
visible. Unsigned builds still call `xcodebuild` directly.

When updating iCTRL, check that a second failure still stops packaging and that other
signing errors fail on the first attempt. Run `Scripts/test-xcodebuild-retry.sh` from
`vendor/iCTRL` to check these cases without a signing team.

## Building the runner

Build it under a bundle prefix of your own (the first run takes your signing team from the
keychain and writes `iCTRL/Config/Local.xcconfig`, which is not tracked):

```bash
cd vendor/iCTRL && ICTRL_BUNDLE_PREFIX=com.yourname.stardive make ipa
```

The build rewrites `iCTRLKit/BuildStamp.swift`; restore it with `git checkout` afterwards.
