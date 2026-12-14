"""Launch the mounted AppImage twice on a private Xvfb display. No real profile or UI input."""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import tempfile
import time

from Xlib import X, display, protocol


@contextmanager
def mounted(image, env):
    process = subprocess.Popen([image, '--appimage-mount'], env=env, stdout=subprocess.PIPE, text=True)
    try:
        if not select.select([process.stdout], [], [], 30)[0]:
            raise RuntimeError('AppImage mount did not report its root')
        root = Path(process.stdout.readline().strip())
        if not root.is_absolute() or not (root / 'AppRun').is_file():
            raise RuntimeError('AppImage mount unavailable')
        yield root
    finally:
        process.terminate()
        process.wait(timeout=15)
        process.stdout.close()


def expect_eligible(command, env, expected):
    report = subprocess.check_output([command, '--cloudless-qualify-updater'], env=env, timeout=60)
    if json.loads(report)['eligible'] is not expected:
        raise RuntimeError(f'expected managed update eligibility: {expected}')


def check_installations(image, env):
    expect_eligible(image, env, True)
    expect_eligible(image, {**env, 'APPIMAGE_EXTRACT_AND_RUN': '1'}, False)
    # Two *live* superblocks with the same label, bytes and filename. Each must
    # identify only its own backing inode, even if APPIMAGE points at its peer.
    peer = image.parent / 'other' / image.name
    peer.parent.mkdir()
    shutil.copy2(image, peer)
    with mounted(image, env) as a, mounted(peer, env) as b:
        for root, own, other in [(a, image, peer), (b, peer, image)]:
            for candidate, expected in [(own, True), (other, False)]:
                expect_eligible(root / 'AppRun', {**env, 'APPDIR': str(root), 'APPIMAGE': str(candidate)}, expected)


def host_open(pid, profile):
    # A database left by the first launch is not evidence about the second one.
    database = profile / 'packages/package-host.sqlite3'
    for fd in Path(f'/proc/{pid}/fd').iterdir():
        try:
            if fd.samefile(database):
                return True
        except FileNotFoundError:
            pass  # Transient descriptor or database not created yet.
    return False


def launch(image, profile, env, screen):
    process = subprocess.Popen([image, '--data-dir', profile], env=env)
    try:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f'desktop exited during startup: {process.returncode}')
            windows = [w for w in screen.screen().root.query_tree().children
                       if w.get_attributes().map_state == X.IsViewable and w.get_wm_name() == 'Cloudless']
            if windows and host_open(process.pid, profile):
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
    parser = argparse.ArgumentParser()
    parser.add_argument('image')
    parser.add_argument('--require-managed-updates', action='store_true')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='cloudless-desktop-smoke-') as tmp:
        home = Path(tmp)
        image = home / 'Cloudless.AppImage'
        shutil.copyfile(args.image, image)
        image.chmod(0o700)
        env = {**os.environ, 'HOME': tmp, 'GDK_BACKEND': 'x11', 'GDK_SCALE': '1'}
        for var in ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPIMAGE_EXTRACT_AND_RUN', 'WAYLAND_DISPLAY']:
            env.pop(var, None)
        if args.require_managed_updates:
            check_installations(image, env)
        screen = display.Display()
        for _ in range(2):
            launch(image, home / 'profile', env, screen)
        print('AppImage window opened, initialized the Package Host, closed, and reopened the same profile.')
