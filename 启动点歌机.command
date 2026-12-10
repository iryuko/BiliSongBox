#!/bin/bash
set -eu
cd "$(dirname "$0")"
if [ -x ./runtime/node ]; then
  export PATH="$PWD/runtime:$PATH"
  exec ./runtime/node src/server.js --open
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null && [ -x /Applications/ChatGPT.app/Contents/Resources/node ]; then
  export PATH="/Applications/ChatGPT.app/Contents/Resources:$PATH"
fi
if ! command -v node >/dev/null || ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"; then
  echo "请先安装 Node.js 24 或更高版本，详见 README.md。"
  exit 1
fi
if [ ! -d node_modules/express ] || [ ! -d node_modules/ws ] || [ ! -d node_modules/qrcode ] || [ ! -f node_modules/@music163/ncm-cli/dist/index.js ]; then
  if ! command -v npm >/dev/null; then
    echo "首次启动需要 npm，请使用包含 npm 的 Node.js 发行版。"
    exit 1
  fi
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
fi
exec node src/server.js --open
