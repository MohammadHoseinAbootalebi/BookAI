#!/usr/bin/env sh
set -eu

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BIN_DIR="${HOME}/.local/bin"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/BookReader" <<EOF
#!/usr/bin/env sh
set -eu
cd "$PROJECT_DIR"
if [ -z "\${BOOKREADER_BUILD_HTTP_PROXY:-}" ]; then
  for proxy_url in "\${HTTPS_PROXY:-}" "\${https_proxy:-}" "\${HTTP_PROXY:-}" "\${http_proxy:-}"; do
    if [ -n "\$proxy_url" ]; then
      BOOKREADER_BUILD_HTTP_PROXY="\$proxy_url"
      break
    fi
  done
fi
if [ -z "\${BOOKREADER_BUILD_HTTP_PROXY:-}" ]; then
  for proxy_url in http://127.0.0.1:8118 http://localhost:8118 http://127.0.0.1:8080; do
    if command -v curl >/dev/null 2>&1 && curl --silent --show-error --fail --max-time 2 --proxy "\$proxy_url" "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" -o /dev/null 2>/dev/null; then
      BOOKREADER_BUILD_HTTP_PROXY="\$proxy_url"
      break
    fi
  done
fi
if [ -n "\${BOOKREADER_BUILD_HTTP_PROXY:-}" ]; then
  export BOOKREADER_BUILD_HTTP_PROXY
  printf 'Using build proxy %s\n' "\$BOOKREADER_BUILD_HTTP_PROXY" >&2
fi
case "\${1:-up}" in
  down) exec docker compose down ;;
  logs) exec docker compose logs -f ;;
  up) if [ "\${1:-}" = up ]; then shift; fi; exec docker compose up --build "\$@" ;;
  *) echo "Usage: BookReader [up|down|logs]" >&2; exit 2 ;;
esac
EOF
chmod +x "$BIN_DIR/BookReader"
printf 'Installed %s\n' "$BIN_DIR/BookReader"
case ":${PATH}:" in *":$BIN_DIR:"*) ;; *) printf 'Add this to your shell configuration if needed: export PATH="$BIN_DIR:$PATH"\n' ;; esac
