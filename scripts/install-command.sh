#!/usr/bin/env sh
set -eu

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BIN_DIR="${HOME}/.local/bin"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/BookReader" <<EOF
#!/usr/bin/env sh
set -eu
cd "$PROJECT_DIR"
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
