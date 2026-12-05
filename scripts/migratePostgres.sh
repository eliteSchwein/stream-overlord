#!/usr/bin/env bash
### Adds PostgreSQL (user database + money systems) to an existing streambot install.
### Run it as the user that runs the streambot, from anywhere:
###   bash scripts/migratePostgres.sh
### Safe to run multiple times.
set -euo pipefail

### set color variables
green=$(echo -en "\e[92m")
yellow=$(echo -en "\e[93m")
red=$(echo -en "\e[91m")
default=$(echo -en "\e[39m")

warn_msg(){
  echo -e "${red}<!!!!> $1${default}"
}

status_msg(){
  echo; echo -e "${yellow}###### $1${default}"
}

ok_msg(){
  echo; echo -e "${green}>>>>>> $1${default}"
}

if [[ ${UID} == '0' ]]; then
    warn_msg "You cant run this script as Root!"
    warn_msg "Run it as the user that runs the streambot (the database user is named after it)."
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_USER="$USER"
DB_NAME="streambot"
SERVICE="stream-overlord"

status_msg "Install PostgreSQL and create database '$DB_NAME' for user '$DB_USER'"
bash "$SCRIPT_DIR/install_postgres.sh" "$DB_USER" "$DB_NAME"

status_msg "Check database access"
# The bot connects through the local socket with peer auth, exactly like this.
if psql -d "$DB_NAME" -tAc "SELECT 1" >/dev/null 2>&1; then
    ok_msg "User '$DB_USER' can access database '$DB_NAME'"
else
    warn_msg "User '$DB_USER' cannot connect to database '$DB_NAME'."
    warn_msg "Check: psql -d $DB_NAME -c 'SELECT 1'"
    exit 1
fi

status_msg "Restart the streambot so it connects right away"
if systemctl --user cat "$SERVICE" >/dev/null 2>&1; then
    systemctl --user restart "$SERVICE"
    ok_msg "Restarted $SERVICE"
else
    warn_msg "User service '$SERVICE' not found - restart the streambot yourself."
    warn_msg "(It also connects on its own within a minute, it retries automatically.)"
fi

ok_msg "Done. Users and Money systems are now available in the admin panel."
ok_msg "The tables are created automatically on the first connection."
