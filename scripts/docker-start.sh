#!/bin/sh
# Starts VM Bridge in its container (see the Dockerfile) as the vmbridge user, not root. Railway mounts volumes owned by
# root, so while still root this gives the data folder to vmbridge, then drops root before VM Bridge starts.
set -eu
data="${VMBRIDGE_HOME:-/data}"
port="${PORT:-3774}"
if [ "$(id -u)" != 0 ]; then
  # Already started as another user, such as with Railway's RAILWAY_RUN_UID: the data folder must be theirs.
  exec vmbridge run --port "$port"
fi
mkdir -p "$data"
# Only a new volume, made by root, needs it. After that the folder is vmbridge's, and so is everything VM Bridge saved.
if [ "$(stat -c %U "$data")" != vmbridge ]; then chown -R vmbridge:vmbridge "$data"; fi
export HOME=/home/vmbridge
exec setpriv --reuid=vmbridge --regid=vmbridge --init-groups vmbridge run --port "$port"
