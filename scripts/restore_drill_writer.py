"""Synthetic append-only writer for the restore drill.

Each write follows the order that the backup order assumes: the object is
stored first (create-only, never replaced), then the row that refers to it is
committed. A write enters the ledger only after both steps were acknowledged.
The writer never updates or deletes anything, so a backup that copies the
database first and the objects afterwards can leave objects without rows, but
never rows without objects.
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime

from cryptography.fernet import Fernet

from scripts.restore_drill_checks import WriteLedger, WriteRecord, make_secret_plaintext

JOIN_TIMEOUT_SECONDS = 120.0


class SyntheticWriter:
    def __init__(
        self,
        *,
        ledger: WriteLedger,
        store: Callable[[str, bytes], None],
        insert: Callable[[WriteRecord], None],
        cipher_material: bytes,
        key_prefix: str,
        object_bytes: int,
        redact: Callable[[str], str] = lambda text: text,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._ledger = ledger
        self._store = store
        self._insert = insert
        self._cipher = Fernet(cipher_material)
        self._prefix = key_prefix.strip("/")
        self._object_bytes = object_bytes
        self._redact = redact
        self._clock = clock
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.error: str | None = None

    def write_one(self) -> WriteRecord:
        seq = self._ledger.begin()
        key = f"{self._prefix}/{seq:010d}.bin"
        body = secrets.token_bytes(self._object_bytes)
        digest = hashlib.sha256(body).hexdigest()
        self._store(key, body)
        plaintext = make_secret_plaintext()
        ciphertext = self._cipher.encrypt(plaintext.encode("utf-8")).decode("ascii")
        record = WriteRecord(
            seq=seq,
            written_at=self._clock(),
            object_key=key,
            object_size=len(body),
            object_sha256=digest,
            secret_ciphertext=ciphertext,
            secret_plaintext=plaintext,
        )
        self._insert(record)
        self._ledger.commit(record)
        return record

    def seed(self, count: int) -> None:
        for _ in range(count):
            self.write_one()

    def start(self, writes_per_second: float) -> None:
        if self._thread is not None:
            raise RuntimeError("the writer is already running")
        self._thread = threading.Thread(
            target=self._loop, args=(writes_per_second,), name="restore-drill-writer"
        )
        self._thread.start()

    def _loop(self, writes_per_second: float) -> None:
        interval = 1.0 / writes_per_second
        due = time.monotonic()
        while not self._stop.is_set():
            try:
                self.write_one()
            except Exception as error:  # RZ-22-01-JUSTIFIED: a thread boundary must report any failure to the drill instead of dying silently
                self.error = self._redact(f"{type(error).__name__}: {error}")[:300]
                return
            due += interval
            delay = due - time.monotonic()
            if delay > 0:
                self._stop.wait(delay)
            else:
                due = time.monotonic()

    def stop(self) -> None:
        """Stop after the write in flight; safe to call more than once."""
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(JOIN_TIMEOUT_SECONDS)
            if thread.is_alive():
                self.error = self.error or "the writer thread did not stop in time"
            else:
                self._thread = None

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()
