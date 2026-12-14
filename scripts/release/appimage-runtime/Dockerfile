# The same static musl/libfuse/squashfuse build as upstream type2-runtime.
# The caller checks the resulting executable's SHA-256 before packaging it.
FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab AS build
RUN apk add --no-cache bash alpine-sdk util-linux file autoconf automake libtool xz \
    eudev-dev gettext-dev linux-headers meson zstd-dev zstd-static zlib-dev \
    zlib-static clang musl-dev mimalloc-dev
WORKDIR /tmp/up
RUN wget -qO /tmp/runtime.tar.gz https://api.github.com/repos/AppImage/type2-runtime/tarball/fedfad51acc2860b2916a1eef32ba4a500ff31ef \
    && echo 'a1601c596b81768626afca9abecf0137092d2d7b281bb6c4b9067d2c79e44a21  /tmp/runtime.tar.gz' | sha256sum -c - \
    && tar -xf /tmp/runtime.tar.gz --strip-components=1 \
    && scripts/common/install-dependencies.sh
COPY mount-witness.patch /tmp/mount-witness.patch
RUN patch -p1 < /tmp/mount-witness.patch \
    && printf '%s\n' fedfad5-cloudless-witness-v1 > src/runtime/version \
    && scripts/build-runtime.sh
FROM scratch
COPY --from=build /tmp/up/out/runtime-x86_64 /
