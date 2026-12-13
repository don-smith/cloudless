"""Launch the mounted AppImage twice on a private Xvfb display. No real profile or UI input."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from Xlib import X, display, protocol


def launch(image, profile, env, screen):
    process = subprocess.Popen([image, '--data-dir', profile], env=env)
    try:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f'desktop exited during startup: {process.returncode}')
            windows = [w for w in screen.screen().root.query_tree().children
                       if w.get_attributes().map_state == X.IsViewable and w.get_wm_name() == 'Cloudless']
            if windows and (profile / 'packages/package-host.sqlite3').is_file():
                break
            time.sleep(.2)
        else:
            raise RuntimeError('no mapped Cloudless window with an initialized Package Host')
        # Use GTK's normal close request, not SIGTERM or XDestroyWindow.
        window = windows[0]
        window.send_event(protocol.event.ClientMessage(window=window, client_type=screen.intern_atom('WM_PROTOCOLS'),
                          data=(32, [screen.intern_atom('WM_DELETE_WINDOW'), X.CurrentTime, 0, 0, 0])))
        screen.flush()
        if process.wait(timeout=150) != 0:
            raise RuntimeError('desktop did not close normally')
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('Usage: dbus-run-session -- xvfb-run -a python3 smoke-linux-desktop.py PATH.AppImage')
    with tempfile.TemporaryDirectory(prefix='cloudless-desktop-smoke-') as tmp:
        home = Path(tmp)
        image = home / 'Cloudless.AppImage'
        shutil.copyfile(sys.argv[1], image)
        image.chmod(0o700)
        env = {**os.environ, 'HOME': tmp, 'GDK_BACKEND': 'x11', 'GDK_SCALE': '1'}
        for var in ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPIMAGE_EXTRACT_AND_RUN', 'WAYLAND_DISPLAY']:
            env.pop(var, None)
        screen = display.Display()
        for _ in range(2):
            launch(image, home / 'profile', env, screen)
        print('AppImage window opened, initialized the Package Host, closed, and reopened the same profile.')
