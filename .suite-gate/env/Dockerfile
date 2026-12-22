FROM ghcr.io/astral-sh/uv:0.7.9 AS uv
FROM oven/bun:1.4.5 AS bun
FROM node:22.17.0-bookworm-slim AS node
FROM python:3.13.3-slim-bookworm

# The base image ships no compiled standard library and the test user cannot write one,
# so every Python start would recompile its imports (132 ms against 48 ms).
RUN python3 -m compileall -q -j 4 /usr/local/lib/python3.13

COPY --from=uv /uv /usr/local/bin/uv
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node /usr/local/bin/node /usr/local/bin/node

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl dbus-bin dbus-daemon ffmpeg git iproute2 openssl procps \
      python3-dbus python3-gi ripgrep rsync unzip \
      fonts-liberation fonts-noto-cjk \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
      libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 \
      libpango-1.0-0 libsecret-1-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxkbcommon0 libxrandr2 \
 && rm -rf /var/lib/apt/lists/*

# Both remote accounts use UID/GID 1000. The private D-Bus fixture resolves its
# own UID through passwd even though suite-gate already starts it as non-root.
RUN groupadd --gid 1000 suite-gate \
 && useradd --uid 1000 --gid 1000 --no-create-home --home-dir /tmp/suite-gate-home suite-gate

# Match the Chrome series used by the board's private Secret Service test.
RUN curl --fail --silent --show-error --location --retry 3 \
      https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/linux64/chrome-linux64.zip \
      --output /tmp/chrome.zip \
 && printf '%s  /tmp/chrome.zip\n' 6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7 \
      | sha256sum --check \
 && unzip -q /tmp/chrome.zip -d /opt \
 && rm /tmp/chrome.zip \
 && printf '%s\n' '#!/bin/sh' \
      'export XDG_CURRENT_DESKTOP=GNOME' \
      'exec /opt/chrome-linux64/chrome --disable-dev-shm-usage "$@"' \
      > /usr/local/bin/suite-gate-chrome \
 && chmod 755 /usr/local/bin/suite-gate-chrome \
 && /usr/local/bin/suite-gate-chrome --version

# /work is mounted over the checkout at runtime, so keep installed modules outside it.
WORKDIR /opt/suite-gate/board
COPY inputs/board/package.json inputs/board/bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts \
 && ln -s /opt/suite-gate/board/node_modules /node_modules \
 && chmod a+w /opt/suite-gate/board/node_modules

# Browser processes and Bun workers share the container's PID budget.
ENV CHROME=/usr/local/bin/suite-gate-chrome \
    LAT_BOARD_TEST_WORKERS=4 \
    PATH=/opt/suite-gate/board/node_modules/.bin:${PATH} \
    UV_CACHE_DIR=/opt/suite-gate/uv-cache \
    UV_LINK_MODE=copy \
    UV_PYTHON=/usr/local/bin/python3

# Warm both registered uv --with environments. The receiving UID owns a private container
# layer and can update cache entries regardless of its host UID or GID.
RUN uv run --no-project --with 'ruamel.yaml>=0.18' python -c 'import ruamel.yaml' \
 && uv run --no-project --with textual==8.2.8 python -c 'import textual' \
 && python3 -m compileall -q -j 4 /opt/suite-gate/uv-cache \
 && chmod -R a+rwX /opt/suite-gate/uv-cache

# The composer checks terminal font geometry without changing font selection in other tests.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-noto-mono jq \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/suite-gate/terminal-fonts \
 && mv /usr/share/fonts/truetype/dejavu /opt/suite-gate/terminal-fonts/ \
 && mv /usr/share/fonts/truetype/noto/NotoSansMono-*.ttf /opt/suite-gate/terminal-fonts/ \
 && printf '%s\n' '<?xml version="1.0"?>' '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">' \
      '<fontconfig>' '<include>/etc/fonts/fonts.conf</include>' \
      '<dir>/opt/suite-gate/terminal-fonts</dir>' '</fontconfig>' \
      > /opt/suite-gate/terminal-fonts.conf \
 && fc-cache -f

ENV LAT_SCREEN_TEST_FONTCONFIG=/opt/suite-gate/terminal-fonts.conf \
    USER=suite-gate \
    LOGNAME=suite-gate

WORKDIR /work
