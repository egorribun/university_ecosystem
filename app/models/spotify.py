import uuid
from datetime import datetime

from sqlalchemy import UUID, Boolean, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db.base import Base
from app.core.db.encryption import EncryptedString
from app.models.constraints import max_length_check

# Bounds for text the Spotify Web API returns. The API documents no limits, so each
# is a multiple of the real format and the writers in app/api/spotify.py fit values
# to it instead of letting the database reject them.
# Track IDs are 22-character base-62 strings; user IDs are short account names.
SPOTIFY_TRACK_ID_MAX_LENGTH = 64
SPOTIFY_USER_ID_MAX_LENGTH = 128
# All 24 documented scopes joined by spaces are 490 characters.
SPOTIFY_SCOPE_MAX_LENGTH = 1024
SPOTIFY_DISPLAY_NAME_MAX_LENGTH = 256
# Track, artist list and album names.
SPOTIFY_NAME_MAX_LENGTH = 512
# open.spotify.com links are about 55 characters and image URLs about 65; 2048
# matches every other URL column.
SPOTIFY_URL_MAX_LENGTH = 2048


class SpotifyIntegration(Base):
    __tablename__ = "spotify_integrations"
    __table_args__ = (
        max_length_check(
            "spotify_integrations", "spotify_user_id", SPOTIFY_USER_ID_MAX_LENGTH
        ),
        max_length_check("spotify_integrations", "scope", SPOTIFY_SCOPE_MAX_LENGTH),
        max_length_check(
            "spotify_integrations", "display_name", SPOTIFY_DISPLAY_NAME_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_track_id", SPOTIFY_TRACK_ID_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_track_name", SPOTIFY_NAME_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_artist_name", SPOTIFY_NAME_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_album_name", SPOTIFY_NAME_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_track_url", SPOTIFY_URL_MAX_LENGTH
        ),
        max_length_check(
            "spotify_integrations", "last_album_image_url", SPOTIFY_URL_MAX_LENGTH
        ),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
    )
    spotify_user_id: Mapped[str | None] = mapped_column(
        String(), unique=True, index=True
    )
    access_token: Mapped[str | None] = mapped_column(EncryptedString(), nullable=True)
    refresh_token: Mapped[str | None] = mapped_column(EncryptedString(), nullable=True)
    token_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    scope: Mapped[str | None] = mapped_column(String())
    display_name: Mapped[str | None] = mapped_column(String())
    is_connected: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", index=True
    )
    is_playing: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", index=True
    )
    last_checked_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    last_track_id: Mapped[str | None] = mapped_column(String(), index=True)
    last_track_name: Mapped[str | None] = mapped_column(String())
    last_artist_name: Mapped[str | None] = mapped_column(String())
    last_album_name: Mapped[str | None] = mapped_column(String())
    last_track_url: Mapped[str | None] = mapped_column(String())
    last_album_image_url: Mapped[str | None] = mapped_column(String())

    user = relationship("User", back_populates="spotify", lazy="noload")  # RZ-33-06

    def __repr__(self) -> str:
        return (
            f"<SpotifyIntegration(user_id={self.user_id}, "
            f"connected={self.is_connected}, playing={self.is_playing})>"
        )
