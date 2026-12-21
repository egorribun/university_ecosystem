#!/bin/sh
# Scheduled PostgreSQL backups for the production Compose stack (service `db-backup`).
#
# The pinned PostgreSQL image already ships pg_dump, pg_restore and GNU coreutils, so
# nothing is installed and no cron daemon runs: a small loop sleeps until the next
# slot of DB_BACKUP_TIMES in DB_BACKUP_TIMEZONE, dumps every database and prunes old
# dumps. Dumps use the custom format with --no-owner --no-privileges, like the Helm
# CronJob and scripts/backup_db.py, so every restore path is the same.
#
# The databases are PGDATABASE (the application) and then
# DB_BACKUP_SERVICE_DATABASES (spicedb, temporal, temporal_visibility), one pg_dump
# each. They are not one transaction. SpiceDB is dumped after the application
# database, and again whenever the application database is, so restored
# permissions are never older than the rows they protect.
#
# Uploaded files, the off-host copy and the metrics belong to the `backup-agent`
# service (scripts/backup_agent.py), which reads this directory.
#
# Modes (first argument):
#   loop         default: catch up when a slot was missed, then dump at every slot.
#   once         dump every database now, with the configured retries; non-zero
#                when one of them fails.
#   healthcheck  exit 0 while every database has a successful dump that is young
#                enough.
#   seconds-until-next SECONDS_OF_DAY, seconds-since-last SECONDS_OF_DAY
#                print the schedule arithmetic for a local time of day.
#
# Environment (all but the credentials have defaults):
#   PGHOST (postgres), PGPORT (5432), PGUSER, PGDATABASE, PGPASSWORD_FILE
#   DB_BACKUP_SERVICE_DATABASES ("spicedb temporal temporal_visibility")
#   DB_BACKUP_DIR (/backups)           DB_BACKUP_TIMES ("02:00 14:00", local HH:MM)
#   DB_BACKUP_TIMEZONE (Europe/Moscow) DB_BACKUP_KEEP (14 newest dumps)
#   DB_BACKUP_ATTEMPTS (3)             DB_BACKUP_RETRY_DELAY_SECONDS (300)
#   DB_BACKUP_POLL_SECONDS (300)       DB_BACKUP_MAX_AGE_SECONDS (longest gap + 1 h)
#   DB_BACKUP_ZONEINFO_DIR (/usr/share/zoneinfo)
#
# The password comes only from the file named by PGPASSWORD_FILE (a Compose secret);
# a plain PGPASSWORD is refused. It is handed to pg_dump through that one command's
# environment and is never logged. Files in DB_BACKUP_DIR:
#   <database>-<UTC yyyymmddThhmmssZ>.dump          the dump, published by a rename
#   <database>-<UTC yyyymmddThhmmssZ>.dump.sha256   its checksum, `sha256sum -c` format
#   .last-success-<database>                        "<epoch seconds> <dump name>"
#   .last-result-<database>                         "<epoch seconds> ok|failed"
set -eu
set +x
# Group-readable: backup-agent reads the dumps and markers as a member of the group.
umask 027
LC_ALL=C
export LC_ALL

die() {
    printf '%s [db-backup] ERROR: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
    exit 64
}

log() {
    printf '%s [db-backup] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

err() {
    printf '%s [db-backup] ERROR: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

# Print a validated whole number without leading zeros (08 is not octal here).
whole_number() {
    case $2 in
        '' | *[!0-9]*) die "$1 must be a whole number" ;;
    esac
    [ "${#2}" -le 7 ] || die "$1 is too long"
    number=$2
    while [ "${#number}" -gt 1 ] && [ "${number#0}" != "$number" ]; do
        number=${number#0}
    done
    [ "$number" -ge "$3" ] && [ "$number" -le "$4" ] || die "$1 must be between $3 and $4"
    printf '%s\n' "$number"
}

load_schedule() {
    DB_BACKUP_DIR=${DB_BACKUP_DIR:-/backups}
    DB_BACKUP_TIMEZONE=${DB_BACKUP_TIMEZONE:-Europe/Moscow}
    zoneinfo=${DB_BACKUP_ZONEINFO_DIR:-/usr/share/zoneinfo}
    case $DB_BACKUP_TIMEZONE in
        '' | *[!A-Za-z0-9_+/-]* | /* | *..*) die "DB_BACKUP_TIMEZONE is not a time zone name" ;;
    esac
    # An unknown name would silently mean UTC, so the zone file must exist.
    [ -f "$zoneinfo/$DB_BACKUP_TIMEZONE" ] || die "unknown time zone $DB_BACKUP_TIMEZONE"
    slots=
    times=
    for time_of_day in ${DB_BACKUP_TIMES:-02:00 14:00}; do
        case $time_of_day in
            [0-9]:[0-5][0-9] | [0-1][0-9]:[0-5][0-9] | 2[0-3]:[0-5][0-9]) ;;
            *) die "DB_BACKUP_TIMES entries must look like 02:00 (local HH:MM)" ;;
        esac
        hour=$(whole_number DB_BACKUP_TIMES "${time_of_day%%:*}" 0 23)
        minute=$(whole_number DB_BACKUP_TIMES "${time_of_day#*:}" 0 59)
        slots="$slots $((hour * 3600 + minute * 60))"
        times="$times $time_of_day"
    done
    [ -n "$slots" ] || die "DB_BACKUP_TIMES names no time"
    SLOTS=${slots# }
    TIMES=${times# }
    DB_BACKUP_KEEP=$(whole_number DB_BACKUP_KEEP "${DB_BACKUP_KEEP:-14}" 1 9999)
    DB_BACKUP_POLL_SECONDS=$(whole_number DB_BACKUP_POLL_SECONDS "${DB_BACKUP_POLL_SECONDS:-300}" 1 3600)
}

# The application database first, then the service databases.
load_databases() {
    case ${PGDATABASE-} in
        '' | *[!A-Za-z0-9_]*) die "PGDATABASE must be a plain database name" ;;
    esac
    DATABASES=$PGDATABASE
    for database in ${DB_BACKUP_SERVICE_DATABASES-spicedb temporal temporal_visibility}; do
        case $database in
            *[!A-Za-z0-9_]*) die "DB_BACKUP_SERVICE_DATABASES must list plain database names" ;;
        esac
        case " $DATABASES " in
            *" $database "*) die "database $database is listed twice" ;;
        esac
        DATABASES="$DATABASES $database"
    done
}

# Longest gap between two slots, in seconds (a day for a single slot).
longest_gap_seconds() {
    longest=0
    for slot in $SLOTS; do
        gap=86400
        for other in $SLOTS; do
            distance=$((other - slot))
            [ "$distance" -gt 0 ] || distance=$((distance + 86400))
            [ "$distance" -ge "$gap" ] || gap=$distance
        done
        [ "$gap" -le "$longest" ] || longest=$gap
    done
    printf '%s\n' "$longest"
}

load_database() {
    [ -z "${PGPASSWORD-}" ] || die "a plain PGPASSWORD is not accepted; set PGPASSWORD_FILE"
    PGHOST=${PGHOST:-postgres}
    PGPORT=${PGPORT:-5432}
    export PGHOST PGPORT
    [ -n "${PGUSER-}" ] || die "PGUSER is required"
    load_databases
    DB_BACKUP_ATTEMPTS=$(whole_number DB_BACKUP_ATTEMPTS "${DB_BACKUP_ATTEMPTS:-3}" 1 10)
    DB_BACKUP_RETRY_DELAY_SECONDS=$(whole_number DB_BACKUP_RETRY_DELAY_SECONDS "${DB_BACKUP_RETRY_DELAY_SECONDS:-300}" 0 3600)
    password_file=${PGPASSWORD_FILE-}
    [ -n "$password_file" ] && [ -f "$password_file" ] && [ -r "$password_file" ] ||
        die "PGPASSWORD_FILE must name a readable file"
    password=$(tr -d '\r\n' < "$password_file")
    [ -n "$password" ] || die "the password file is empty"
    [ -d "$DB_BACKUP_DIR" ] && [ -w "$DB_BACKUP_DIR" ] ||
        die "$DB_BACKUP_DIR must be a writable directory"
}

# Seconds since local midnight in DB_BACKUP_TIMEZONE.
clock_seconds() {
    clock=$(TZ=$DB_BACKUP_TIMEZONE date +'%-H %-M %-S') || return 1
    hour=${clock%% *}
    rest=${clock#* }
    minute=${rest%% *}
    second=${rest#* }
    [ "$clock" = "$hour $minute $second" ] || return 1
    case $hour$minute$second in
        '' | *[!0-9]*) return 1 ;;
    esac
    printf '%s\n' $((hour * 3600 + minute * 60 + second))
}

# Seconds from a local time of day to the next slot; a slot that is exactly now
# counts as passed, so a dump that ends within its own second is not repeated.
seconds_until_next() {
    best=
    for slot in $SLOTS; do
        wait_for=$((slot - $1))
        [ "$wait_for" -gt 0 ] || wait_for=$((wait_for + 86400))
        { [ -n "$best" ] && [ "$best" -le "$wait_for" ]; } || best=$wait_for
    done
    printf '%s\n' "$best"
}

# Seconds from the most recent slot (possibly yesterday's) to a local time of day.
seconds_since_last() {
    best=
    for slot in $SLOTS; do
        elapsed=$(($1 - slot))
        [ "$elapsed" -ge 0 ] || elapsed=$((elapsed + 86400))
        { [ -n "$best" ] && [ "$best" -le "$elapsed" ]; } || best=$elapsed
    done
    printf '%s\n' "$best"
}

# Epoch seconds of the newest successful dump of database $1; fails when there is none.
last_success() {
    marker=$DB_BACKUP_DIR/.last-success-$1
    [ -f "$marker" ] || return 1
    last=
    read -r last _ < "$marker" || return 1
    case $last in
        '' | *[!0-9]*) return 1 ;;
    esac
    printf '%s\n' "$last"
}

# Remove what a killed run left behind. Only this service writes to the directory.
remove_leftovers() {
    for leftover in "$DB_BACKUP_DIR"/.*.partial "$DB_BACKUP_DIR"/.*.partial.sha256 \
        "$DB_BACKUP_DIR"/.last-success-*.new "$DB_BACKUP_DIR"/.last-result-*.new; do
        [ -e "$leftover" ] || continue
        rm -f -- "${leftover:?}" || err "cannot remove $leftover"
    done
    for checksum in "$DB_BACKUP_DIR"/*.dump.sha256; do
        [ -e "$checksum" ] || continue
        [ -e "${checksum%.sha256}" ] || rm -f -- "${checksum:?}" || err "cannot remove $checksum"
    done
}

# Keep the newest DB_BACKUP_KEEP dumps of database $1. Only names this script
# generates match; a file an operator adds by hand is never touched. A failure here
# is reported but does not undo the backup that was just published.
prune_old_dumps() {
    set -- "$DB_BACKUP_DIR/$1"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.dump
    [ -e "$1" ] || return 0
    while [ "$#" -gt "$DB_BACKUP_KEEP" ]; do
        if rm -f -- "${1:?}" "${1:?}.sha256"; then
            log "retention: removed ${1##*/} (keeping the newest $DB_BACKUP_KEEP)"
        else
            err "retention: cannot remove ${1##*/}"
        fi
        shift
    done
}

take_backup() {
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    while [ -e "$DB_BACKUP_DIR/$1-$stamp.dump" ]; do
        sleep 1
        stamp=$(date -u +%Y%m%dT%H%M%SZ)
    done
    name=$1-$stamp.dump
    published=$DB_BACKUP_DIR/$name
    partial=$DB_BACKUP_DIR/.$name.partial
    started=$(date +%s)
    rm -f -- "${partial:?}" "${partial:?}.sha256"
    log "dumping $1 from $PGHOST:$PGPORT as $PGUSER into $name"
    if ! PGDATABASE=$1 PGPASSWORD=$password PGCONNECT_TIMEOUT=10 pg_dump --format=custom \
        --no-owner --no-privileges --lock-wait-timeout=120s --file="$partial"; then
        rm -f -- "${partial:?}"
        err "pg_dump failed"
        return 1
    fi
    if [ ! -s "$partial" ]; then
        rm -f -- "${partial:?}"
        err "pg_dump produced an empty file"
        return 1
    fi
    if ! pg_restore --list "$partial" > /dev/null; then
        rm -f -- "${partial:?}"
        err "the dump cannot be read back (pg_restore --list failed)"
        return 1
    fi
    if ! digest=$(sha256sum < "$partial"); then
        rm -f -- "${partial:?}"
        err "cannot compute the checksum"
        return 1
    fi
    digest=${digest%% *}
    size=$(wc -c < "$partial")
    # The checksum is published first and the dump last: the dump is the commit.
    if ! printf '%s  %s\n' "$digest" "$name" > "$partial.sha256" ||
        ! mv -f -- "$partial.sha256" "$published.sha256" ||
        ! mv -f -- "$partial" "$published"; then
        rm -f -- "${partial:?}" "${partial:?}.sha256" "${published:?}.sha256"
        err "cannot publish $name"
        return 1
    fi
    if ! write_marker ".last-success-$1" "$(date +%s) $name"; then
        err "cannot record the success of $name"
        return 1
    fi
    log "backup complete: $name $size bytes sha256=$digest in $(($(date +%s) - started)) s"
    prune_old_dumps "$1"
    return 0
}

# Replace a marker file atomically.
write_marker() {
    printf '%s\n' "$2" > "$DB_BACKUP_DIR/$1.new" && mv -f -- "$DB_BACKUP_DIR/$1.new" "$DB_BACKUP_DIR/$1"
}

record_result() {
    write_marker ".last-result-$1" "$(date +%s) $2" || err "cannot record the result for $1"
}

# Dump database $1 with the configured retries.
run_with_retries() {
    attempt=1
    while :; do
        if take_backup "$1"; then
            record_result "$1" ok
            return 0
        fi
        if [ "$attempt" -ge "$DB_BACKUP_ATTEMPTS" ]; then
            record_result "$1" failed
            err "backup failed after $attempt attempt(s): $1"
            return 1
        fi
        err "attempt $attempt of $DB_BACKUP_ATTEMPTS failed; retrying in $DB_BACKUP_RETRY_DELAY_SECONDS s"
        attempt=$((attempt + 1))
        nap "$DB_BACKUP_RETRY_DELAY_SECONDS"
    done
}

# Sleep so that a TERM from `docker stop` is handled at once.
nap() {
    sleep "$1" &
    wait "$!"
}

# True when database $1 has no dump since the most recent slot (or none at all):
# after a restart, a host reboot or an outage, and again once a slot has come.
# $2 is the epoch time of that slot.
slot_missed() {
    last=$(last_success "$1") || return 0
    [ "$last" -lt "$2" ]
}

any_slot_missed() {
    for database in $DATABASES; do
        ! slot_missed "$database" "$1" || return 0
    done
    return 1
}

# Dump every database that has no dump since the slot at epoch $1. After a new dump
# of the application database, the others are dumped again, so they are newer.
# One failure does not stop the other databases.
run_round() {
    round_failed=
    redo=
    for database in $DATABASES; do
        if [ -z "$redo" ] && ! slot_missed "$database" "$1"; then
            continue
        fi
        if run_with_retries "$database"; then
            [ "$database" != "$PGDATABASE" ] || redo=1
        else
            round_failed=1
        fi
    done
    [ -z "$round_failed" ]
}

run_all() {
    round_failed=
    for database in $DATABASES; do
        run_with_retries "$database" || round_failed=1
    done
    [ -z "$round_failed" ]
}

# Wait before the next round for a slot that keeps failing: the retry delay times the
# number of failed rounds, between one second and one hour.
retry_backoff() {
    delay=$((DB_BACKUP_RETRY_DELAY_SECONDS * $1))
    [ "$delay" -le 3600 ] || delay=3600
    [ "$delay" -ge 1 ] || delay=1
    printf '%s\n' "$delay"
}

# One pass per poll: dump when a slot has passed without a successful dump, and keep
# trying (with a growing but bounded wait) until one succeeds; otherwise sleep until
# the next slot, at most one poll at a time.
loop() {
    trap 'log "stopping"; exit 0' TERM INT
    remove_leftovers
    log "backing up $DATABASES at $TIMES $DB_BACKUP_TIMEZONE, keeping the newest $DB_BACKUP_KEEP dumps of each in $DB_BACKUP_DIR"
    failed_rounds=0
    starting=1
    while :; do
        if ! now=$(clock_seconds); then
            err "cannot read the clock for $DB_BACKUP_TIMEZONE"
            nap 60
            continue
        fi
        slot_start=$(($(date +%s) - $(seconds_since_last "$now")))
        if any_slot_missed "$slot_start"; then
            if [ "$failed_rounds" -gt 0 ]; then
                log "retrying the dump that the latest slot is waiting for"
            elif [ -n "$starting" ]; then
                log "no dump since the last scheduled slot; taking one now"
            else
                log "scheduled slot reached"
            fi
            starting=
            if run_round "$slot_start"; then
                failed_rounds=0
            else
                failed_rounds=$((failed_rounds + 1))
                wait_for=$(retry_backoff "$failed_rounds")
                err "no dump for the latest slot yet; trying again in $wait_for s"
                nap "$wait_for"
            fi
            continue
        fi
        starting=
        wait_for=$(seconds_until_next "$now")
        [ "$wait_for" -le "$DB_BACKUP_POLL_SECONDS" ] || wait_for=$DB_BACKUP_POLL_SECONDS
        nap "$wait_for"
    done
}

healthcheck() {
    limit=${DB_BACKUP_MAX_AGE_SECONDS:-$(($(longest_gap_seconds) + 3600))}
    limit=$(whole_number DB_BACKUP_MAX_AGE_SECONDS "$limit" 1 8640000)
    healthy=0
    for database in $DATABASES; do
        if ! last=$(last_success "$database"); then
            printf 'no successful backup recorded yet for %s\n' "$database" >&2
            healthy=1
            continue
        fi
        age=$(($(date +%s) - last))
        if [ "$age" -gt "$limit" ]; then
            printf 'the newest successful backup of %s is %s s old (limit %s s)\n' "$database" "$age" "$limit" >&2
            healthy=1
        fi
    done
    return "$healthy"
}

mode=${1:-loop}
case $mode in
    loop)
        load_schedule
        load_database
        loop
        ;;
    once)
        load_schedule
        load_database
        remove_leftovers
        run_all
        ;;
    healthcheck)
        load_schedule
        load_databases
        healthcheck
        ;;
    seconds-until-next | seconds-since-last)
        load_schedule
        seconds=$(whole_number SECONDS_OF_DAY "${2-}" 0 86399)
        if [ "$mode" = seconds-until-next ]; then
            seconds_until_next "$seconds"
        else
            seconds_since_last "$seconds"
        fi
        ;;
    *)
        die "unknown mode $mode (loop, once, healthcheck, seconds-until-next, seconds-since-last)"
        ;;
esac
