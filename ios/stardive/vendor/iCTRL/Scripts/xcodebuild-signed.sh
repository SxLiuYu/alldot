#!/bin/bash
# Added by Stardive (2026). See vendor/VENDORED.md.
set -euo pipefail

# Automatic signing can replace a profile after Xcode has planned to embed it.
# A fresh build plan picks up the new profile. Retry only this error, once.
log="$(mktemp "${TMPDIR:-/tmp}/ictrl-xcodebuild.XXXXXX")"
trap 'rm -f "$log"' EXIT
status=0
xcodebuild "$@" 2>&1 | tee "$log" || status=$?
if [[ $status -ne 0 ]] && grep -Eq "error: Build input file cannot be found: '.*/Provisioning Profiles/[^/]+\.mobileprovision'" "$log"; then
    echo "Xcode couldn't find the provisioning profile it selected. Retrying the signed build once..." >&2
    xcodebuild "$@"
else
    exit "$status"
fi
