#!/bin/bash

export LOCATION="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export APP_NAME="Mao"
export PROD_SESSION_NAME="mao-prod"
export DEV_SESSION_NAME="mao-dev"
export START_SCRIPT="start.sh"
export STOP_SCRIPT="stop.sh"
export LAUNCH_CONFIG="launch-config.sh"
export LAUNCH_COMMAND="launch-command.sh"
