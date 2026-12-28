from __future__ import annotations

import pytest

from app.core.static import is_private_static_path


@pytest.mark.parametrize(
    "path",
    [
        "",
        "/",
        "///",
        "\\",
        "\\\\",
        "%2f",
        "%5C",
        "%252F/",
        ".",
        "./",
        "%2e",
        "static",
        "static/",
        "/static/",
    ],
)
def test_empty_root_and_dot_paths_are_public(path: str) -> None:
    assert is_private_static_path(path) is False


@pytest.mark.parametrize(
    "prefix",
    [
        "chat_uploads",
        "event_files",
        "quarantine",
    ],
)
def test_private_prefixes_match_with_slash_and_static_variants(prefix: str) -> None:
    assert is_private_static_path(prefix) is True
    assert is_private_static_path(f"/{prefix}") is True
    assert is_private_static_path(f"///{prefix}") is True
    assert is_private_static_path(f"{prefix}/") is True
    assert is_private_static_path(f"/{prefix}/") is True
    assert is_private_static_path(f"///{prefix}///") is True
    assert is_private_static_path(f"{prefix}/item/file.txt") is True
    assert is_private_static_path(f"{prefix}\\item\\file.txt") is True
    assert is_private_static_path(f"\\{prefix}\\file.txt") is True
    assert is_private_static_path(f"{prefix}\\") is True
    assert is_private_static_path(f"static/{prefix}") is True
    assert is_private_static_path(f"/static/{prefix}/item/file.txt") is True
    assert is_private_static_path(f"///static//{prefix}//file.txt") is True
    assert is_private_static_path(f"./static/{prefix}/file.txt") is True
    assert is_private_static_path(f"static/./{prefix}/file.txt") is True
    assert is_private_static_path(f"./{prefix}/file.txt") is True
    assert is_private_static_path(f"static/{prefix}/") is True


@pytest.mark.parametrize(
    "path",
    [
        "chat_uploads_public/file.txt",
        "chat_uploads2/file.txt",
        "event_files_archive/agenda.pdf",
        "quarantined/item.bin",
        "Chat_Uploads/room_a/file.txt",
        "Event_Files/event_a/agenda.pdf",
        "Quarantine/item.bin",
        " chat_uploads/room_a/file.txt",
        "Xchat_uploads/room_a/file.txt",
        "chat_uploads /file.txt",
        "avatars/avatar.png",
        "static/avatars/avatar.png",
        "avatars/chat_uploads/file.txt",
        "files/event_files/agenda.pdf",
        "public/quarantine/item.bin",
        "static/static/chat_uploads/file.txt",
        "static_files/chat_uploads/file.txt",
        "static/chat_uploads_public/file.txt",
    ],
)
def test_similar_nested_and_repeated_static_prefixes_are_public(path: str) -> None:
    assert is_private_static_path(path) is False


@pytest.mark.parametrize(
    "path",
    [
        r"XX\XXchat_uploads/room_a/file.txt",
        r"chat_uploadsXX\XXfile.txt",
        r"XX\XXevent_files/event_a/agenda.pdf",
        r"static/XX\XXquarantine/item.bin",
        r"static\XX\XXchat_uploads\file.txt",
    ],
)
def test_backslash_normalization_preserves_surrounding_characters(path: str) -> None:
    assert is_private_static_path(path) is False


@pytest.mark.parametrize(
    "path",
    [
        "chat_uploads%2Froom_a%2Ffile.txt",
        "chat_uploads%2ffile.txt",
        "%2Fchat_uploads/file.txt",
        "%2f%2fquarantine/item.bin",
        "chat_uploads%5Croom_a%5Cfile.txt",
        "%5cevent_files%5cagenda.pdf",
        "chat_uploads%252Froom_a/file.txt",
        "static%255Cevent_files%255Cagenda.pdf",
        "%252563hat_uploads%25252ffile.txt",
        "%2e/event_files/agenda.pdf",
        "chat_uploads/100%.txt",
    ],
)
def test_percent_encoded_private_paths_are_blocked(path: str) -> None:
    assert is_private_static_path(path) is True


@pytest.mark.parametrize(
    "path",
    [
        "avatars%2F",
        "avatars%5Cimage.png",
        "avatars/%C3%A9.png",
        "avatars/%FF.png",
        "avatars/100%.txt",
        "%zz/avatars/image.png",
        "chat_uploads%/file.txt",
        "%20chat_uploads/file.txt",
        "static/%252fstatic/chat_uploads/file.txt",
    ],
)
def test_percent_encoded_public_paths_remain_public(path: str) -> None:
    assert is_private_static_path(path) is False


@pytest.mark.parametrize(
    "path",
    [
        "..",
        "/..",
        "../",
        "a/../b",
        "../static/chat_uploads/file.txt",
        "static/room_a/../avatar.png",
        "chat_uploads/room_a/../file.txt",
        r"room_a\..\avatar.png",
        "%2e%2e/avatars/avatar.png",
        "static/%252e%252e/chat_uploads/file.txt",
        "%2E%2E%5Cfile.txt",
    ],
)
def test_parent_traversal_segments_are_blocked(path: str) -> None:
    assert is_private_static_path(path) is True


@pytest.mark.parametrize(
    "path",
    [
        "./avatars/avatar.png",
        "avatars/a..b.png",
        "avatars/.../image.png",
        "avatars/..hidden/image.png",
        "avatars/hidden../image.png",
    ],
)
def test_dots_within_segment_names_are_public(path: str) -> None:
    assert is_private_static_path(path) is False
