# Rebuild the Linux release runtime

From the repository root, export the runtime into an empty directory:

```sh
out=$(mktemp -d)
docker buildx build --platform linux/amd64 --output "type=local,dest=$out" scripts/release/appimage-runtime
sha256sum "$out/runtime-x86_64"
```

Compare the digest with `runtimeSha` in [`../appimage-tools.mjs`](../appimage-tools.mjs). The release script performs this check before it installs the runtime into the bundler's cache. To reuse the verified file on a builder without Docker, set `CLOUDLESS_APPIMAGE_RUNTIME` to its absolute path. Keep a copy with the reviewed build tools; a missing upstream package must not lead to accepting a different digest.

## What differs from upstream

The [source revision](https://github.com/AppImage/type2-runtime/tree/fedfad51acc2860b2916a1eef32ba4a500ff31ef) matches the previous stock runtime. The Dockerfile pins the source archive and Alpine base image. The upstream dependency script verifies the libfuse and squashfuse archives. The [local patch](mount-witness.patch) adds a read-only root attribute, `user.cloudless.appimage.v1`. It makes no changes to the AppImage file format or updater signatures.

The server returns `pid:backing_fd:mount_root_fd`. The backing descriptor is the one squashfuse actually reads. The keepalive thread opens the root after mounting and before it signals readiness. Cloudless checks the server executable and backing inode, then compares the root inode and kernel mount ID to those of its own installation. The numbers in the response alone do not grant permission to update.

When changing the pin, review the patch against the new upstream source, reproduce the runtime, and test two simultaneous mounts of independent files with the same name and bytes. Repeat the signed installed upgrade on Ubuntu 24.04 GA and Arch. Do not use a FUSE source label as a substitute for a descriptor check.
