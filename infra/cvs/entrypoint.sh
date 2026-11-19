#!/busybox sh
# Entrypoint of the credential-verification-service on Railway (the official image has no shell
# and no Node.js, so this is the shell form of infra/entrypoint.mjs for its one secret).
#
# SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT holds the ANCHOR account's wallet export,
# base64-encoded. It is written to a fresh 0700 directory on /dev/shm (a tmpfs) as a 0600 file,
# CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT is set to its path, and the base64 variable is unset
# before the service starts. Nothing secret is printed.
set -eu
B=/busybox
name=SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT
value="$($B printenv "$name" || true)"
if [ -z "$value" ]; then
  echo '{"level":"error","name":"entrypoint","msg":"SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT is not set"}' >&2
  exit 1
fi
if ! $B grep -q ' /dev/shm tmpfs ' /proc/mounts; then
  echo '{"level":"error","name":"entrypoint","msg":"/dev/shm is not a tmpfs; secrets are never written to disk"}' >&2
  exit 1
fi
umask 077
dir="$($B mktemp -d /dev/shm/opentab-XXXXXX)"
file="$dir/anchor.export"
if ! printf '%s' "$value" | $B base64 -d > "$file" 2>/dev/null || [ ! -s "$file" ]; then
  echo '{"level":"error","name":"entrypoint","msg":"SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT is not base64"}' >&2
  exit 1
fi
unset value SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT
export CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT="$file"
echo "{\"level\":\"info\",\"name\":\"entrypoint\",\"msg\":\"secret file materialized\",\"variable\":\"$name\",\"bytes\":$($B stat -c %s "$file")}" >&2
exec credential-verification-service "$@"
