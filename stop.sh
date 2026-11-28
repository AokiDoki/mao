#!/bin/bash

# Config #
if [ ! -n "$LOCATION" ]; then
	cd "$(dirname "${BASH_SOURCE[0]}")"
	source "./launch-config.sh"
fi

# Flags #
IS_DEV=false
ATTACH=false
for arg in "$@"; do
	case "$arg" in
		--dev) IS_DEV=true ;;
		-x) ATTACH=true ;;
	esac
done

if [ "$IS_DEV" = true ]; then
	SESSION_NAME="$DEV_SESSION_NAME"
else
	SESSION_NAME="$PROD_SESSION_NAME"
fi

# Script #
cd "$LOCATION"

echo "Stopping $APP_NAME..."
kill $(ps h --ppid $(screen -ls | grep "$SESSION_NAME" | cut -d. -f1) -o pid)

if [ "$ATTACH" = true ]; then
	screen -x "$SESSION_NAME"
fi

if screen -ls "$SESSION_NAME" > /dev/null 2>&1; then
	sleep 1

	while screen -ls "$SESSION_NAME" > /dev/null 2>&1; do
		echo "Waiting for $APP_NAME to shutdown gracefully..."
		sleep 1
	done
fi
