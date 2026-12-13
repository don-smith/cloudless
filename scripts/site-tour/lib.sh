# Shared settings for the site tour scripts. Sourced, not run.
TOUR_DIR=$(cd "$(dirname "$(realpath "$0")")" && pwd)
REPO_ROOT=$(cd "$TOUR_DIR/../.." && pwd)
CAPTURES="$REPO_ROOT/.captures"   # gitignored: raw PNGs and the compiled window helper
# Window size in points. The macOS title bar (32 points) is trimmed later,
# which leaves a 900 x 1000 point frame: 1800 x 2000 pixels on a Retina screen.
WINDOW_W=900
WINDOW_H=1032
TITLE_BAR_PX=64

# Prints the pid of a running dev profile, such as alice or bob.
profile_pid() {
  pgrep -f "cloudless-desktop --data-dir .*/\.cloudless-dev/$1\$" | head -1
}

# Prints "window-id pid" lines for every on-screen window, compiling the helper once.
list_windows() {
  if [ ! -x "$CAPTURES/bin/windows" ] || [ "$TOUR_DIR/windows.swift" -nt "$CAPTURES/bin/windows" ]; then
    mkdir -p "$CAPTURES/bin"
    swiftc -O -o "$CAPTURES/bin/windows" "$TOUR_DIR/windows.swift" >/dev/null
  fi
  "$CAPTURES/bin/windows"
}
