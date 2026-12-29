# Run Cloudless Desktop alongside Headless on Linux

Desktop and Headless can run on the same Linux machine. Each one needs its own data directory, because one application owns each directory. Desktop starts its own Core Runtime and Package Host. It is not a graphical client for the Headless service.

## Put both in the same Workspace

Link each Installation as a device of the same Person. Both then sign their writes as that Person, and both receive that Person's private data.

- **Headless:** follow [Link as a device of an existing Person](headless/README.md#link-as-a-device-of-an-existing-person).
- **Desktop:** on a device that is already in the Workspace, open the Workspace settings. Under **Add a device**, select **Copy device pairing invitation**. In the new Desktop Installation, paste it under **Link this device** and enter a device name. The invitation expires after 5 minutes.

Only an Installation that is not yet in the Workspace can link. A normal Workspace invitation creates a separate member instead. Use one for a [relay node](headless/README.md#run-a-relay-node), not for your own device.

Linking does not copy Package registrations, External Gateway settings, or folder mappings. Set those up on each Installation.

## What each path holds

| Typical path | Contents |
|---|---|
| `~/Applications/Cloudless.AppImage` | The Desktop executable. Keep it in a writable directory so that it can update in place. It holds no user data. |
| `~/.local/share/cloudless-headless/` | The Headless Installation, if you use the example user unit: identity, Core database, blobs, and Package Host state. The `--data-dir` value in your unit is authoritative. |
| `${XDG_DATA_HOME:-$HOME/.local/share}/team.cloudless.desktop/` | The default Desktop data directory. WebKitGTK, the Linux webview, also writes its own files here. A directory with only webview files is not a Cloudless Installation. |
| `~/.local/share/cloudless/external-gateway/` | Client and setup state for the External Gateway, including the private credentials that `cdls` uses. It is not an Installation. |
| Any other directory passed to `--data-dir` | A separate Installation, whatever its name. It can hold an identity and real Workspace content. |

## If Desktop refuses to start the first time

On a new Linux machine, Desktop can stop at first launch with this message in its log:

```text
the private data path is not a private Cloudless directory
```

This is a known issue, present in 0.3.5. WebKitGTK writes files to the default data directory before Cloudless initializes it. Cloudless then refuses the directory, because it does not recognize the contents. FUSE and the Headless service are not the cause. Do not create a marker file by hand or change ownership to bypass the check.

For a new Desktop Installation, give Desktop its own directory:

```sh
"$HOME/Applications/Cloudless.AppImage" --data-dir "${XDG_DATA_HOME:-$HOME/.local/share}/team.cloudless.desktop/profile"
```

Cloudless creates the directory. Use the same path every time: a different path creates a new identity. If you already have a Desktop Installation, use its existing path instead.

If you start Desktop from a launcher, add the option to the `Exec=` line of its `.desktop` file. Write both paths in full, because desktop entries do not expand `$HOME` or `~`:

```ini
Exec=/home/you/Applications/Cloudless.AppImage --data-dir /home/you/.local/share/team.cloudless.desktop/profile
```

## Before you delete an old data directory

1. Check the `--data-dir` value in your Headless unit and in each desktop launcher. Do not delete a directory that one of them uses.
2. Check that no running Cloudless process uses the directory. The `application.lock` file stays after exit, so its presence does not mean that the Installation is running. Never delete the lock to open the directory in a second application.
3. Make a private backup. Keep it until you are sure that you no longer need the identity, local data, or Package registrations.

Do not run a copy of a data directory as a second Installation.
