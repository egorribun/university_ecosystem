#!/bin/sh
# Entry point of Grafana under docker-compose.backup-alerts.yml. It provisions the
# backup alert mail while BACKUP_ALERT_EMAIL is set and removes it while the
# address is empty, then starts Grafana. The mail server, its TLS mode and its
# password file are the application's (SMTP_*, MAIL_FROM).
set -eu

source_dir=${BACKUP_ALERT_SOURCE:-/backup-alerts}
alerting=${GF_PATHS_PROVISIONING:-/etc/grafana/provisioning}/alerting
grafana=${GRAFANA_RUN:-/run.sh}

fail() {
    printf 'backup alerts: %s\n' "$1" >&2
    exit 1
}

if [ -z "${BACKUP_ALERT_EMAIL:-}" ]; then
    cp "$source_dir/disabled.yaml" "$alerting/backup-alerts.yaml"
    exec "$grafana" "$@"
fi

# Several addresses are separated by ";" or ",", without spaces.
set -f
saved_ifs=$IFS
IFS=';,'
for address in $BACKUP_ALERT_EMAIL; do
    # No spaces, line breaks or display names.
    bare=$(printf '%s' "$address" | tr -d '[:space:]<>')
    [ "$bare" = "$address" ] || fail "BACKUP_ALERT_EMAIL is not a list of addresses"
    case $address in
        *@*@*) fail "BACKUP_ALERT_EMAIL is not a list of addresses" ;;
        ?*@?*) ;;
        *) fail "BACKUP_ALERT_EMAIL is not a list of addresses" ;;
    esac
done
IFS=$saved_ifs
set +f

# Grafana refuses a bad repeat interval without naming the variable.
interval=${BACKUP_ALERT_REPEAT_INTERVAL:-}
duration='([0-9]+w)?([0-9]+d)?([0-9]+h)?([0-9]+m)?([0-9]+s)?'
if ! printf '%s' "$interval" | tr '\n' '!' | grep -Eqx "$duration" ||
    ! printf '%s' "$interval" | grep -q '[1-9]'; then
    fail "BACKUP_ALERT_REPEAT_INTERVAL must be a duration like 30m, 12h or 1d"
fi

[ -n "${SMTP_HOST:-}" ] || fail "SMTP_HOST is empty"
port=${SMTP_PORT:-587}
case $(printf '%s' "${SMTP_SECURITY:-starttls}" | tr '[:upper:]' '[:lower:]') in
    starttls) policy=MandatoryStartTLS ;;
    ssl)
        # Grafana speaks implicit TLS on port 465 only.
        [ "$port" = 465 ] || fail "SMTP_SECURITY=ssl needs SMTP_PORT=465 here"
        policy=NoStartTLS
        ;;
    none) policy=NoStartTLS ;;
    *) fail "SMTP_SECURITY must be starttls, ssl or none" ;;
esac

# MAIL_FROM may carry a display name; Grafana wants the bare address.
from=$(printf '%s' "${MAIL_FROM:-}" | sed 's/.*<\([^<>]*\)>.*/\1/')
[ -n "$from" ] || fail "MAIL_FROM is empty"

if [ -n "${SMTP_USER:-}" ]; then
    password_file=${SMTP_PASSWORD_FILE:-}
    [ -n "$password_file" ] && [ -r "$password_file" ] ||
        fail "cannot read SMTP_PASSWORD_FILE; grant UID 472 read access to the secret"
    export GF_SMTP_USER="$SMTP_USER"
    # Grafana reads the file itself, so the password enters no environment or log.
    export GF_SMTP_PASSWORD="\$__file{$password_file}"
fi

export GF_SMTP_ENABLED=true
export GF_SMTP_HOST="$SMTP_HOST:$port"
export GF_SMTP_STARTTLS_POLICY="$policy"
export GF_SMTP_FROM_ADDRESS="$from"
export GF_SMTP_FROM_NAME="University Ecosystem"
cp "$source_dir/rules.yaml" "$alerting/backup-alerts.yaml"
exec "$grafana" "$@"
