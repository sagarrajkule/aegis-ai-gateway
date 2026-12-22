#!/usr/bin/env bash
# Self-signed CA + server certificate for the TLS stand-ins (never use outside this simulation).
set -euo pipefail
cd "$(dirname "$0")" && mkdir -p certs && cd certs
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=aegis-sim-ca" -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=aegis-sim" -keyout server.key -out server.csr 2>/dev/null
printf "subjectAltName=DNS:upstash,DNS:neon,DNS:pooler,DNS:localhost,IP:127.0.0.1\n" > ext.cnf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile ext.cnf -out server.crt 2>/dev/null
chmod 600 ca.key     # only this script signs with it
chmod 644 server.key # read by the Redis/Postgres/PgBouncer containers as non-root users
