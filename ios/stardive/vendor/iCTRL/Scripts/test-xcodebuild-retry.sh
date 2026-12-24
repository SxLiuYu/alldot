#!/bin/bash
# Added by Stardive (2026). Exercise the build recipe without Xcode or a signing team.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ictrl-build-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir Scripts
ln -s /usr/bin/true Scripts/stamp-build.sh
ln -s "$root/Scripts/xcodebuild-signed.sh" Scripts/xcodebuild-signed.sh
export PATH="$tmp:$PATH"

cat > xcodebuild <<'SH'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> calls
input="/Users/test/Library/Developer/Xcode/UserData/Provisioning Profiles/ABC.mobileprovision"
case "$SCENARIO" in
    success) exit 0 ;;
    recover) if [[ $(wc -l < calls) -eq 2 ]]; then exit 0; fi ;;
    source) input="/src/Missing.swift" ;;
    manual) input="/src/Custom.mobileprovision" ;;
    signing) echo "error: Signing for 'iCTRL' requires a development team." >&2; exit 65 ;;
esac
echo "error: Build input file cannot be found: '$input'. Did you forget to declare this file as an output?" >&2
exit 65
SH
chmod +x xcodebuild

check() {
    local scenario=$1 expected=$2 attempts=$3 unsigned=${4:-0} result=success
    : > calls
    # Skip the download and project generation. Only the build recipe should run.
    SCENARIO="$scenario" make -f "$root/Makefile" -o Frameworks/IDevice.xcframework \
        -o iCTRL.xcodeproj/project.pbxproj build UNSIGNED="$unsigned" > log 2>&1 || result=failure
    if [[ $result != "$expected" || $(wc -l < calls) -ne $attempts || $(sort -u calls | wc -l) -ne 1 ]]; then
        echo "Unexpected result for $scenario (UNSIGNED=$unsigned)" >&2
        cat log calls >&2
        exit 1
    fi
}

check success success 1
check recover success 2
check persistent failure 2
check source failure 1
check manual failure 1
check signing failure 1
check recover failure 1 1
echo "xcodebuild retry checks passed"
