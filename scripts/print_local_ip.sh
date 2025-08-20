#!/usr/bin/env bash
set -euo pipefail
# Print candidate local IPv4 addresses for phone access.
if command -v ip >/dev/null 2>&1; then
  ip -4 addr show | awk '/inet /{print $2}' | cut -d/ -f1
elif command -v ifconfig >/dev/null 2>&1; then
  ifconfig | awk '/inet /{print $2}' | grep -v 127.0.0.1
else
  echo "No ip/ifconfig found"
fi
