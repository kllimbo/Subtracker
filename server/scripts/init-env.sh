#!/usr/bin/env bash
set -euo pipefail
ENV_FILE="$HOME/subio-server/.env"
if [ ! -f "$ENV_FILE" ]; then
  PASS="$(openssl rand -hex 24)"
  cat > "$ENV_FILE" <<EOF
PORT=3000
HOST=0.0.0.0
POSTGRES_USER=subio
POSTGRES_PASSWORD=${PASS}
POSTGRES_DB=subio
DATABASE_URL=postgres://subio:${PASS}@db:5432/subio
ALLOWED_ORIGINS=http://127.0.0.1:4173,http://127.0.0.1:5173,http://localhost:5173
APP_ORIGIN=http://127.0.0.1:4173
COOKIE_SECURE=false
SMTP_HOST=mail
SMTP_PORT=1025
SMTP_FROM=Subio <no-reply@subio.local>
EOF
  chmod 600 "$ENV_FILE"
  echo 'Created ~/subio-server/.env'
else
  echo 'Keeping existing ~/subio-server/.env'
fi
