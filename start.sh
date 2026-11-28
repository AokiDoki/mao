#!/bin/bash

# Config #
cd "$(dirname "${BASH_SOURCE[0]}")"
source "./launch-config.sh"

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

if screen -ls "$SESSION_NAME" > /dev/null 2>&1; then
	echo "Restarting $APP_NAME..."
	if [ "$IS_DEV" = true ]; then
		"./$STOP_SCRIPT" --dev
	else
		"./$STOP_SCRIPT"
	fi
fi

echo "Starting $APP_NAME..."

if [ "$IS_DEV" = true ]; then
	screen -dmS "$SESSION_NAME" "$LOCATION/$LAUNCH_COMMAND" --dev
else
	screen -dmS "$SESSION_NAME" "$LOCATION/$LAUNCH_COMMAND"
fi

if [ "$ATTACH" = true ]; then
	screen -x "$SESSION_NAME"
fi
