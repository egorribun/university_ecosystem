"""Drop the Spotify integration table.

Revision ID: 202612220002
Revises: 202612220001

The Spotify integration was removed (ADR-062). Its only table,
``spotify_integrations``, holds each account's encrypted access and refresh
tokens, Spotify profile name and last played track. No other table refers to it,
so the revision drops it together with its constraints, indexes and foreign key
to ``users``.

Apply it only when no instance of a release that still had the integration is
serving: such an instance reads this table and fails once it is gone.

Revision 202612220001 already erased the stored rows; any added since are lost. Downgrade recreates the table empty,
with the columns, keys, indexes and length checks it had, so that an earlier
release starts again; every account has to connect Spotify anew.

The 10 second lock timeout and the 60 second statement timeout keep a busy
database from queueing behind the ``ACCESS EXCLUSIVE`` locks.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612220002"
down_revision: str = "202612220001"
branch_labels = None
depends_on = None

# The columns, keys and length checks of the table as revisions 202611020000 and
# 202612130001 left it.
_CREATE_TABLE = """CREATE TABLE IF NOT EXISTS public.spotify_integrations (
    spotify_user_id character varying,
    access_token text,
    refresh_token text,
    token_expires_at timestamp with time zone,
    scope character varying,
    display_name character varying,
    is_connected boolean DEFAULT false NOT NULL,
    is_playing boolean DEFAULT false NOT NULL,
    last_checked_at timestamp with time zone,
    last_track_id character varying,
    last_track_name character varying,
    last_artist_name character varying,
    last_album_name character varying,
    last_track_url character varying,
    last_album_image_url character varying,
    user_id uuid NOT NULL,
    CONSTRAINT spotify_integrations_pkey PRIMARY KEY (user_id),
    CONSTRAINT fk_spotify_integrations_user_id FOREIGN KEY (user_id)
        REFERENCES public.users (id) ON DELETE CASCADE,
    CONSTRAINT ck_spotify_integrations_spotify_user_id_max_length
        CHECK (length(spotify_user_id) <= 128),
    CONSTRAINT ck_spotify_integrations_scope_max_length
        CHECK (length(scope) <= 1024),
    CONSTRAINT ck_spotify_integrations_display_name_max_length
        CHECK (length(display_name) <= 256),
    CONSTRAINT ck_spotify_integrations_last_track_id_max_length
        CHECK (length(last_track_id) <= 64),
    CONSTRAINT ck_spotify_integrations_last_track_name_max_length
        CHECK (length(last_track_name) <= 512),
    CONSTRAINT ck_spotify_integrations_last_artist_name_max_length
        CHECK (length(last_artist_name) <= 512),
    CONSTRAINT ck_spotify_integrations_last_album_name_max_length
        CHECK (length(last_album_name) <= 512),
    CONSTRAINT ck_spotify_integrations_last_track_url_max_length
        CHECK (length(last_track_url) <= 2048),
    CONSTRAINT ck_spotify_integrations_last_album_image_url_max_length
        CHECK (length(last_album_image_url) <= 2048)
)"""

_CREATE_INDEXES: tuple[str, ...] = (
    "CREATE INDEX IF NOT EXISTS ix_spotify_integrations_is_connected "
    "ON public.spotify_integrations USING btree (is_connected)",
    "CREATE INDEX IF NOT EXISTS ix_spotify_integrations_is_playing "
    "ON public.spotify_integrations USING btree (is_playing)",
    "CREATE INDEX IF NOT EXISTS ix_spotify_integrations_last_checked_at "
    "ON public.spotify_integrations USING btree (last_checked_at)",
    "CREATE INDEX IF NOT EXISTS ix_spotify_integrations_last_track_id "
    "ON public.spotify_integrations USING btree (last_track_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ix_spotify_integrations_spotify_user_id "
    "ON public.spotify_integrations USING btree (spotify_user_id)",
    "CREATE INDEX IF NOT EXISTS ix_spotify_integrations_token_expires_at "
    "ON public.spotify_integrations USING btree (token_expires_at)",
)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute("DROP TABLE IF EXISTS public.spotify_integrations")


def downgrade() -> None:
    _set_timeouts()
    op.execute(_CREATE_TABLE)
    for statement in _CREATE_INDEXES:
        op.execute(statement)
