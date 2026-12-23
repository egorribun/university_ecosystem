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
#   accept NAME...
#                like once, but take the dumps of the named databases although
#                they shrank: the confirmation of a deliberate large deletion.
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
#   .reference-<database>                           "<rows> <identity>" of the last
#                                                   accepted dump
#
# A new dump is refused when the database collapsed against the last accepted one:
# no rows although there were some, or fewer than half of at least 10. Nothing is
# published or removed, the result is failed, and the dump is tried again until the
# data is back or `accept` confirms the deletion. Temporal's two databases lose rows
# to history retention all the time, so for them the half rule applies only when the
# database was recreated (another cluster or database identity).
set -eu
set +x
# Group-readable: backup-agent reads the dumps and markers as a member of the group.
umask 027
LC_ALL=C
export LC_ALL

# A marker dated further ahead than this was written while the clock was wrong.
CLOCK_SKEW_SECONDS=300
# The databases named after `accept`; their next dump is not compared.
ACCEPTED=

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

# Epoch seconds of the newest successful dump of database $1. Returns 1 when there
# is none and 2 when the marker is dated in the future (the clock was stepped back).
last_success() {
    marker=$DB_BACKUP_DIR/.last-success-$1
    [ -f "$marker" ] || return 1
    last=
    read -r last _ < "$marker" || return 1
    case $last in
        '' | *[!0-9]*) return 1 ;;
    esac
    [ "$last" -le $(($(date +%s) + CLOCK_SKEW_SECONDS)) ] || return 2
    printf '%s\n' "$last"
}

# One backup run at a time: `once` or `accept` next to the loop must not remove what
# the other is writing. The lock is on the directory itself, held by descriptor 9.
lock() {
    exec 9< "$DB_BACKUP_DIR"
    flock "$@" 9
}

unlock() {
    exec 9<&-
}

# Remove what a killed run left behind. Only this service writes to the directory.
remove_leftovers() {
    for leftover in "$DB_BACKUP_DIR"/.*.partial "$DB_BACKUP_DIR"/.*.partial.sha256 \
        "$DB_BACKUP_DIR"/.last-success-*.new "$DB_BACKUP_DIR"/.last-result-*.new \
        "$DB_BACKUP_DIR"/.reference-*.new; do
        [ -e "$leftover" ] || continue
        rm -f -- "${leftover:?}" || err "cannot remove $leftover"
    done
    for checksum in "$DB_BACKUP_DIR"/*.dump.sha256; do
        [ -e "$checksum" ] || continue
        [ -e "${checksum%.sha256}" ] || rm -f -- "${checksum:?}" || err "cannot remove $checksum"
    done
}

# True when the name of dump $1 is dated after $2 (yyyymmddhhmmss, UTC).
dated_after() {
    stamp=${1##*-}
    stamp=${stamp%Z.dump}
    [ "${stamp%T*}${stamp#*T}" -gt "$2" ]
}

# Keep the newest DB_BACKUP_KEEP dumps of database $1. Only names this script
# generates match; a file an operator adds by hand is never touched. A name dated
# in the future comes from a wrong clock and says nothing about the age of its
# dump: it is neither counted nor removed. $2, the dump just published, always
# stays. A failure here is reported but does not undo that backup.
prune_old_dumps() {
    published_dump=$DB_BACKUP_DIR/$2
    set -- "$DB_BACKUP_DIR/$1"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.dump
    [ -e "$1" ] || return 0
    if ! latest=$(date -u -d "@$(($(date +%s) + CLOCK_SKEW_SECONDS))" +%Y%m%d%H%M%S); then
        err "retention: cannot read the clock"
        return 0
    fi
    excess=$((0 - DB_BACKUP_KEEP))
    for old_dump in "$@"; do
        if dated_after "$old_dump" "$latest"; then
            log "retention: ${old_dump##*/} is dated ahead of the server clock; not counted and not removed. Check the server clock first: if it is behind, this is a good dump."
        else
            excess=$((excess + 1))
        fi
    done
    for old_dump in "$@"; do
        [ "$excess" -gt 0 ] || break
        [ "$old_dump" != "$published_dump" ] || continue
        ! dated_after "$old_dump" "$latest" || continue
        if rm -f -- "${old_dump:?}" "${old_dump:?}.sha256"; then
            log "retention: removed ${old_dump##*/} (keeping the newest $DB_BACKUP_KEEP)"
        else
            err "retention: cannot remove ${old_dump##*/}"
        fi
        excess=$((excess - 1))
    done
}

# The rows an archive holds: the data lines of its COPY blocks. COPY text escapes
# backslashes, so no data line can look like the failure marker. SpiceDB's
# transaction log is left out: it grows with every write and is garbage collected
# a day later, which would look like a collapse of healthy data.
dump_rows() {
    counted=$(
        {
            status=0
            pg_restore --data-only --file=- "$1" || status=$?
            # On its own line, also after output that broke off inside a line.
            printf '\n\\!status %s\n' "$status"
        } | awk '
            $1 == "\\!status" { status = $2; next }
            !copy && /^COPY .* FROM stdin;$/ {
                copy = 1
                churn = /^COPY public\.relation_tuple_transaction /
                next
            }
            copy && $0 == "\\." { copy = 0; next }
            copy && !churn { rows++ }
            END { if (status != "0") exit 1; print rows + 0 }
        '
    ) || return 1
    printf '%s\n' "$counted"
}

# Changes when database $1 is recreated: a new cluster or a new database.
database_identity() {
    PGDATABASE=$1 PGPASSWORD=$password PGCONNECT_TIMEOUT=10 psql -XAtq -v ON_ERROR_STOP=1 \
        -c "SELECT system_identifier || ':' || (SELECT oid FROM pg_database WHERE datname = current_database()) FROM pg_control_system()"
}

# "<rows> <identity>" of the last accepted dump of database $1; $2 is the current
# identity, assumed when only the dump itself is left to count. Returns 1 when no
# dump was accepted yet and 2 when the newest one cannot be read.
accepted_reference() {
    database=$1
    identity_now=$2
    if [ -f "$DB_BACKUP_DIR/.reference-$database" ]; then
        reference_rows=
        reference_identity=
        read -r reference_rows reference_identity < "$DB_BACKUP_DIR/.reference-$database" || :
        case $reference_rows in
            '' | *[!0-9]*) ;;
            *)
                printf '%s %s\n' "$reference_rows" "$reference_identity"
                return 0
                ;;
        esac
    fi
    # The last successful dump by its marker: a name from a wrong clock can sort
    # after it.
    newest_name=
    if [ -f "$DB_BACKUP_DIR/.last-success-$database" ]; then
        read -r _ newest_name < "$DB_BACKUP_DIR/.last-success-$database" || :
    fi
    newest_dump=$DB_BACKUP_DIR/$newest_name
    if [ -z "$newest_name" ] || [ ! -f "$newest_dump" ]; then
        set -- "$DB_BACKUP_DIR/$database"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.dump
        [ -e "$1" ] || return 1
        for newest_dump in "$@"; do :; done
    fi
    reference_rows=$(dump_rows "$newest_dump") || return 2
    printf '%s %s\n' "$reference_rows" "$identity_now"
}

# False when a dump of database $1 with $2 rows and identity $3 collapsed against
# the last accepted one; COLLAPSE then says how.
accepts() {
    found=0
    previous=$(accepted_reference "$1" "$3") || found=$?
    [ "$found" -ne 1 ] || return 0
    if [ "$found" -ne 0 ]; then
        COLLAPSE="the last accepted dump cannot be read"
        return 1
    fi
    previous_rows=${previous%% *}
    COLLAPSE="it holds $2 rows, the last accepted dump $previous_rows"
    [ "$previous_rows" -gt 0 ] || return 0
    [ "$2" -gt 0 ] || return 1
    [ "$previous_rows" -ge 10 ] && [ $(($2 * 2)) -lt "$previous_rows" ] || return 0
    case $1 in
        temporal | temporal_visibility) [ "$3" = "${previous#* }" ] ;;
        *) return 1 ;;
    esac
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
    if ! rows=$(dump_rows "$partial") || ! identity=$(database_identity "$1"); then
        rm -f -- "${partial:?}"
        err "cannot compare the dump of $1 with the last accepted one"
        return 1
    fi
    case " $ACCEPTED " in
        *" $1 "*) log "accepting the dump of $1 as confirmed: $rows rows" ;;
        *)
            if ! accepts "$1" "$rows" "$identity"; then
                rm -f -- "${partial:?}"
                err "refused the dump of $1: $COLLAPSE. The old dumps are kept. Restore the database, or confirm a deliberate deletion: backup.sh accept $1"
                return 3
            fi
            ;;
    esac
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
    write_marker ".reference-$1" "$rows $identity" ||
        err "cannot record the reference of $name; the older one stays"
    log "backup complete: $name $size bytes sha256=$digest in $(($(date +%s) - started)) s"
    prune_old_dumps "$1" "$name"
    return 0
}

# Replace a marker file atomically.
write_marker() {
    printf '%s\n' "$2" > "$DB_BACKUP_DIR/$1.new" && mv -f -- "$DB_BACKUP_DIR/$1.new" "$DB_BACKUP_DIR/$1"
}

record_result() {
    if ! write_marker ".last-result-$1" "$(date +%s) $2"; then
        # Never leave an older "ok" standing for this attempt (a full disk):
        # backup-agent reads a success without a result as failed.
        rm -f -- "$DB_BACKUP_DIR/.last-result-$1" || :
        err "cannot record the result for $1"
    fi
}

# Dump database $1 with the configured retries.
run_with_retries() {
    attempt=1
    while :; do
        status=0
        take_backup "$1" || status=$?
        if [ "$status" -eq 0 ]; then
            record_result "$1" ok
            return 0
        fi
        # A refused dump would be refused again: no retries now.
        if [ "$status" -eq 3 ] || [ "$attempt" -ge "$DB_BACKUP_ATTEMPTS" ]; then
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

# True when database $1 has no dump since the most recent slot (or none at all, or
# one dated in the future): after a restart, a host reboot or an outage, and again
# once a slot has come. $2 is the epoch time of that slot.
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
    if lock -n; then
        remove_leftovers
        unlock
    fi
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
            if ! lock -n; then
                unlock
                log "another backup run holds the lock; waiting"
                nap 60
                continue
            fi
            round=0
            run_round "$slot_start" || round=1
            unlock
            if [ "$round" -eq 0 ]; then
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
        status=0
        last=$(last_success "$database") || status=$?
        if [ "$status" -eq 2 ]; then
            printf 'the last successful backup of %s is dated in the future\n' "$database" >&2
            healthy=1
            continue
        fi
        if [ "$status" -ne 0 ]; then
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
    once | accept)
        load_schedule
        load_database
        if [ "$mode" = accept ]; then
            shift
            [ "$#" -gt 0 ] || die "name the databases whose deletion was deliberate"
            for database in "$@"; do
                case " $DATABASES " in
                    *" $database "*) ;;
                    *) die "$database is not one of: $DATABASES" ;;
                esac
            done
            ACCEPTED=$*
        fi
        lock -w 3600 || die "another backup run holds the lock"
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
        die "unknown mode $mode (loop, once, accept, healthcheck, seconds-until-next, seconds-since-last)"
        ;;
esac
