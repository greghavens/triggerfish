#!/bin/bash
# Triggerfish Uninstall Script
#
# Stops the daemon, removes the service, binary, source, config, and logs.
# Usage: bash ~/.triggerfish/src/scripts/uninstall.sh
#   or:  curl -sSL https://raw.githubusercontent.com/greghavens/triggerfish/main/scripts/uninstall.sh | bash
set -e

echo ""
echo "  Triggerfish Uninstaller"
echo "  ======================"
echo ""

# --- Step 1: Stop the daemon ---

if command -v triggerfish &>/dev/null; then
  echo "Stopping daemon..."
  triggerfish stop 2>/dev/null || true
  echo "[ok] Daemon stopped"
fi

# --- Step 2: Remove systemd service (Linux) ---

SYSTEMD_UNIT="${HOME}/.config/systemd/user/triggerfish.service"
if [ -f "${SYSTEMD_UNIT}" ]; then
  echo "Removing systemd service..."
  systemctl --user disable triggerfish.service 2>/dev/null || true
  rm -f "${SYSTEMD_UNIT}"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "[ok] Systemd service removed"
fi

# --- Step 3: Remove launchd plist (macOS) ---

LAUNCHD_PLIST="${HOME}/Library/LaunchAgents/dev.triggerfish.agent.plist"
if [ -f "${LAUNCHD_PLIST}" ]; then
  echo "Removing launchd service..."
  launchctl unload "${LAUNCHD_PLIST}" 2>/dev/null || true
  rm -f "${LAUNCHD_PLIST}"
  echo "[ok] Launchd service removed"
fi

# The standalone installers and CLI emit this exact Info.plist, including on legacy installs.
owned_macos_tidepool_app() {
  local app="$1" plist="$1/Contents/Info.plist" link="$1/Contents/MacOS/triggerfish-tidepool"
  local digest target dir
  for dir in "${app}" "${app}/Contents" "${app}/Contents/MacOS"; do
    [ -d "${dir}" ] && [ ! -L "${dir}" ] || return 1
  done
  [ -f "${plist}" ] && [ ! -L "${plist}" ] && [ -L "${link}" ] || return 1
  target="$(readlink "${link}")" || return 1
  case "${target}" in
    "${HOME}/.local/bin/triggerfish-tidepool"|/usr/local/bin/triggerfish-tidepool) ;;
    *) return 1 ;;
  esac
  digest="$(shasum -a 256 < "${plist}")" || return 1
  [ "${digest%% *}" = "3f9f0c068924a296051443a33b828e6416283242a254a887dcccdc6ee225c51d" ]
}

remove_macos_tidepool_app() {
  local app="${HOME}/Applications/Triggerfish Tidepool.app"
  if owned_macos_tidepool_app "${app}"; then
    rm -f "${app}/Contents/MacOS/triggerfish-tidepool" "${app}/Contents/Info.plist"
    # Keep any files added by the user and their containing directories.
    rmdir "${app}/Contents/MacOS" "${app}/Contents" "${app}" 2>/dev/null || true
  fi
}

if [ "$(uname -s)" = "Darwin" ]; then
  remove_macos_tidepool_app
fi

# --- Step 4: Remove binary ---

for BIN_DIR in /usr/local/bin "${HOME}/.local/bin"; do
  if [ -f "${BIN_DIR}/triggerfish" ]; then
    echo "Removing binary from ${BIN_DIR}..."
    rm -f "${BIN_DIR}/triggerfish"
    echo "[ok] Binary removed"
  fi
done

# --- Step 5: Remove all data ---

if [ -d "${HOME}/.triggerfish" ]; then
  echo "Removing ${HOME}/.triggerfish (source, config, logs)..."
  rm -rf "${HOME}/.triggerfish"
  echo "[ok] All data removed"
fi

echo ""
echo "Triggerfish has been completely uninstalled."
echo ""
