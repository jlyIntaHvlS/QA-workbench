#!/bin/bash
# Shangbao Advisor - blank Linux machine one-command installer (run as root)
# 两种用法：
#   A) 离线包（推荐）：把整个 pub 目录传到新机器，sudo bash install-linux.sh，
#      同目录下有 server.js 等文件就优先本地复制，完全不依赖隧道。
#   B) 在线分发：只传本脚本，从 SRC 指定的 cloudflared 隧道下载（隧道每次重启换址，
#      部署前需先起本地隧道并同步 SRC）。
#      Linux 便携 Node 需联网下载 node-v22.22.2-linux-x64.tar.gz（npmmirror），
#      若要全离线，请提前把该 tar.gz 放到本脚本同目录并命名为 node.tar.gz。
SRC="https://pin-beside-autumn-bureau.trycloudflare.com/pub"
DIR=/opt/shangbao
NODE_VER=22.22.2
HERE="$(cd "$(dirname "$0")" && pwd)"
set -e

if [ "$(id -u)" -ne 0 ]; then echo "please run as root: sudo bash install-linux.sh"; exit 1; fi
mkdir -p "$DIR"

# 1) app files (local copy first, tunnel download as fallback)
for f in server.js index.html extract_text.py workbench.json product-links.json wiki.json kb.json embeddings.json; do
  if [ -f "$HERE/$f" ]; then
    cp "$HERE/$f" "$DIR/$f" && echo "OK $f (local)"
  else
    curl -fsSL "$SRC/$f" -o "$DIR/$f" && echo "OK $f (download)"
  fi
done

# 2) portable node (npmmirror CDN, no system install)
if [ ! -x "$DIR/node/bin/node" ]; then
  if [ -f "$HERE/node.tar.gz" ]; then cp "$HERE/node.tar.gz" /tmp/node.tar.gz
  else curl -fsSL "https://cdn.npmmirror.com/binaries/node/v$NODE_VER/node-v$NODE_VER-linux-x64.tar.gz" -o /tmp/node.tar.gz; fi
  mkdir -p "$DIR/node"
  tar -xzf /tmp/node.tar.gz -C "$DIR/node" --strip-components=1
  rm -f /tmp/node.tar.gz
  echo "OK node"
fi

# 2.5) Python venv for PDF/Word text extraction (best effort; TXT/MD/CSV still work without it)
PYENV=""
if command -v python3 >/dev/null 2>&1; then
  if python3 -m venv "$DIR/venv" >/dev/null 2>&1; then
    if "$DIR/venv/bin/pip" install --disable-pip-version-check -q pypdf pymupdf >/dev/null 2>&1; then
      PYENV="Environment=PYTHON_BIN=$DIR/venv/bin/python"
      echo "OK python venv (pypdf + pymupdf)"
    fi
  fi
  [ -z "$PYENV" ] && echo "WARN python PDF deps unavailable; PDF upload will be rejected, TXT/MD/DOCX still OK"
fi

# 3) systemd service (auto start on boot, auto restart on crash)
cat > /etc/systemd/system/shangbao.service <<EOF
[Unit]
Description=Shangbao Advisor
After=network.target

[Service]
WorkingDirectory=$DIR
Environment=PORT=80
$PYENV
ExecStart=$DIR/node/bin/node $DIR/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now shangbao
sleep 8

# 4) health check
echo "INSTALL_DONE $(curl -s --max-time 15 http://127.0.0.1:80/api/health || echo HEALTH_ERR)"
echo "TIP: open cloud security group inbound TCP 80 in provider console if not reachable from outside."
