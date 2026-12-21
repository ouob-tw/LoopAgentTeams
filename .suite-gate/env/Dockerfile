FROM ghcr.io/astral-sh/uv:0.7.9 AS uv
FROM oven/bun:1.4.5 AS bun
FROM node:22.17.0-bookworm-slim AS node
FROM python:3.13.3-slim-bookworm

COPY --from=uv /uv /usr/local/bin/uv
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node /usr/local/bin/node /usr/local/bin/node

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl dbus-bin dbus-daemon git iproute2 openssl procps \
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

# Both receiving hosts are Linux x86-64. Keep the tested browser and its download fixed.
RUN curl --fail --silent --show-error --location --retry 3 \
      https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-linux64.zip \
      --output /tmp/chrome.zip \
 && printf '%s  /tmp/chrome.zip\n' 6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb \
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
    LAT_BOARD_TEST_WORKERS=2 \
    PATH=/opt/suite-gate/board/node_modules/.bin:${PATH} \
    UV_CACHE_DIR=/opt/suite-gate/uv-cache \
    UV_LINK_MODE=copy \
    UV_PYTHON=/usr/local/bin/python3

# Warm both registered uv --with environments. The receiving UID owns a private container
# layer and can update cache entries regardless of its host UID or GID.
RUN uv run --no-project --with 'ruamel.yaml>=0.18' python -c 'import ruamel.yaml' \
 && uv run --no-project --with textual==8.2.8 python -c 'import textual' \
 && chmod -R a+rwX /opt/suite-gate/uv-cache

WORKDIR /work
