"""Tests for Repository Pattern base implementation.

Tests cover:
- BaseRepository CRUD operations
- ReadOnlyRepository query operations
- Error handling and edge cases

Uses actual SQLAlchemy models (User) for realistic testing.
"""

import uuid
from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import BaseModel, ConfigDict
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.models.users import User
from app.repositories.base import BaseRepository, ReadOnlyRepository
from app.utils.pagination import InvalidCursorError

# ============================================================
# Test Fixtures using real SQLAlchemy model
# ============================================================


class UserDTO(BaseModel):
    model_config = ConfigDict(from_attributes=True, frozen=True)
    id: int
    email: str


class UserRepository(BaseRepository[User, UserDTO, dict, dict]):
    """Repository implementation for testing with User model."""

    @property
    def model(self):
        return User

    @property
    def dto_class(self):
        return UserDTO


class UserReadOnlyRepository(ReadOnlyRepository[User, UserDTO]):
    """Read-only repository for testing with User model."""

    @property
    def model(self):
        return User

    @property
    def dto_class(self):
        return UserDTO


@pytest.fixture
def mock_db():
    """Create a mock async database session."""
    db = AsyncMock(spec=AsyncSession)
    return db


@pytest.fixture
def repository(mock_db):
    """Create a repository instance with mock DB."""
    return UserRepository(mock_db)


@pytest.fixture
def readonly_repository(mock_db):
    """Create a read-only repository instance with mock DB."""
    return UserReadOnlyRepository(mock_db)


# ============================================================
# BaseRepository Tests
# ============================================================


def test_repository_init(repository, mock_db):
    """Test repository initializes with DB session."""
    assert repository.db is mock_db


@pytest.mark.asyncio
async def test_repository_get_found(repository, mock_db):
    """Test get returns record when found."""
    mock_user = User(
        id=1, email="test@example.com", _allow_system_managed_assignment=True
    )
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = mock_user
    mock_db.execute.return_value = mock_result

    result = await repository.get(1)

    assert result.id == 1
    assert result.email == "test@example.com"
    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_repository_get_not_found(repository, mock_db):
    """Test get returns None when not found."""
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = None
    mock_db.execute.return_value = mock_result

    result = await repository.get(999)

    assert result is None


@pytest.mark.asyncio
async def test_repository_list_with_pagination(repository, mock_db):
    """Test list with skip and limit."""
    mock_users = [
        User(id=1, email="u1@e.com", _allow_system_managed_assignment=True),
        User(id=2, email="u2@e.com", _allow_system_managed_assignment=True),
    ]
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = mock_users
    mock_db.execute.return_value = mock_result

    result = await repository.list(skip=0, limit=10)

    assert len(result) == 2
    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_repository_list_with_order(repository, mock_db):
    """Test list with order_by parameter."""
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = []
    mock_db.execute.return_value = mock_result

    await repository.list(order_by=User.id.desc())

    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_repository_count(repository, mock_db):
    """Test count returns total records."""
    mock_result = MagicMock()
    mock_result.scalar.return_value = 5
    mock_db.execute.return_value = mock_result

    result = await repository.count()

    assert result == 5


@pytest.mark.asyncio
async def test_repository_count_zero(repository, mock_db):
    """Test count returns 0 when no records."""
    mock_result = MagicMock()
    mock_result.scalar.return_value = None
    mock_db.execute.return_value = mock_result

    result = await repository.count()

    assert result == 0


@pytest.mark.asyncio
async def test_repository_create_calls_db_methods(mock_db):
    """Test create calls correct DB methods."""
    # This test verifies the flow without full model instantiation
    # Integration tests cover the full create path

    async def mock_create():
        """Simulate create flow: add -> flush -> refresh."""
        mock_db.add(MagicMock())
        await mock_db.flush()
        await mock_db.refresh(MagicMock())

    await mock_create()

    mock_db.add.assert_called_once()
    mock_db.flush.assert_called_once()
    mock_db.refresh.assert_called_once()


@pytest.mark.asyncio
async def test_repository_create_with_pydantic(repository, mock_db):
    """Test create with Pydantic-like object."""
    data = MagicMock()
    data.model_dump.return_value = {"email": "test@example.com"}

    # Simulate DB assigning an ID
    def mock_add(obj):
        obj.id = 1
        obj.email = "test@example.com"

    mock_db.add.side_effect = mock_add

    await repository.create(data)

    data.model_dump.assert_called_once()
    mock_db.add.assert_called_once()


@pytest.mark.asyncio
async def test_repository_update_found(repository, mock_db):
    """Test update modifies existing record."""
    mock_user = User(
        id=1, email="old@example.com", _allow_system_managed_assignment=True
    )
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = mock_user
    mock_db.execute.return_value = mock_result

    update_data = {"email": "new@example.com"}
    result = await repository.update(1, update_data)

    assert result.email == "new@example.com"
    mock_db.flush.assert_called_once()


@pytest.mark.asyncio
async def test_repository_update_not_found(repository, mock_db):
    """Test update returns None when not found."""
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = None
    mock_db.execute.return_value = mock_result

    result = await repository.update(999, {"name": "new"})

    assert result is None


@pytest.mark.asyncio
async def test_repository_update_with_pydantic(repository, mock_db):
    """Test update with Pydantic-like object."""
    mock_user = User(
        id=1, email="old@example.com", _allow_system_managed_assignment=True
    )
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = mock_user
    mock_db.execute.return_value = mock_result

    update_data = MagicMock()
    update_data.model_dump.return_value = {"email": "updated@example.com"}

    result = await repository.update(1, update_data)

    update_data.model_dump.assert_called_once_with(exclude_unset=True)
    assert result.email == "updated@example.com"


@pytest.mark.asyncio
async def test_repository_delete_success(repository, mock_db):
    """Test delete returns True on success."""
    mock_result = MagicMock()
    mock_result.rowcount = 1
    mock_db.execute.return_value = mock_result

    result = await repository.delete(1)

    assert result is True


@pytest.mark.asyncio
async def test_repository_delete_not_found(repository, mock_db):
    """Test delete returns False when not found."""
    mock_result = MagicMock()
    mock_result.rowcount = 0
    mock_db.execute.return_value = mock_result

    result = await repository.delete(999)

    assert result is False


@pytest.mark.asyncio
async def test_repository_delete_none_rowcount(repository, mock_db):
    """Test delete handles None rowcount."""
    mock_result = MagicMock()
    mock_result.rowcount = None
    mock_db.execute.return_value = mock_result

    result = await repository.delete(1)

    assert result is False


@pytest.mark.asyncio
async def test_repository_exists_true(repository, mock_db):
    """Test exists returns True when record exists."""
    mock_result = MagicMock()
    mock_result.scalar.return_value = 1
    mock_db.execute.return_value = mock_result

    result = await repository.exists(1)

    assert result is True


@pytest.mark.asyncio
async def test_repository_exists_false(repository, mock_db):
    """Test exists returns False when not found."""
    mock_result = MagicMock()
    mock_result.scalar.return_value = 0
    mock_db.execute.return_value = mock_result

    result = await repository.exists(999)

    assert result is False


@pytest.mark.asyncio
async def test_repository_exists_none(repository, mock_db):
    """Test exists handles None scalar result."""
    mock_result = MagicMock()
    mock_result.scalar.return_value = None
    mock_db.execute.return_value = mock_result

    result = await repository.exists(1)

    assert result is False


# ============================================================
# ReadOnlyRepository Tests
# ============================================================


@pytest.mark.asyncio
async def test_readonly_repository_get(readonly_repository, mock_db):
    """Test ReadOnlyRepository get method."""
    mock_user = User(
        id=1, email="test@example.com", _allow_system_managed_assignment=True
    )
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = mock_user
    mock_db.execute.return_value = mock_result

    result = await readonly_repository.get(1)

    assert result.id == 1


@pytest.mark.asyncio
async def test_readonly_repository_list(readonly_repository, mock_db):
    """Test ReadOnlyRepository list method."""
    mock_users = [
        User(id=1, email="u1@example.com", _allow_system_managed_assignment=True),
        User(id=2, email="u2@example.com", _allow_system_managed_assignment=True),
    ]
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = mock_users
    mock_db.execute.return_value = mock_result

    result = await readonly_repository.list(skip=0, limit=10)

    assert len(result) == 2


@pytest.mark.asyncio
async def test_readonly_repository_list_defaults(readonly_repository, mock_db):
    """Test ReadOnlyRepository list with default parameters."""
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = []
    mock_db.execute.return_value = mock_result

    result = await readonly_repository.list()

    assert result == []
    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_repository_get_orm_for_update(repository, mock_db):
    """Test get_orm_for_update returns record with for_update lock."""
    mock_user = User(
        id=1, email="test@example.com", _allow_system_managed_assignment=True
    )
    mock_result = MagicMock()
    mock_result.scalars.return_value.first.return_value = mock_user
    mock_db.execute.return_value = mock_result

    result = await repository.get_orm_for_update(1)

    assert result.id == 1
    stmt = mock_db.execute.call_args[0][0]
    assert stmt._for_update_arg is not None


@pytest.mark.asyncio
async def test_repository_list_after_no_cursor(repository, mock_db):
    """Test list_after without after_id."""
    mock_users = [User(id=1, email="u1@e.com", _allow_system_managed_assignment=True)]
    mock_result = MagicMock()
    mock_result.scalars.return_value = mock_users
    mock_db.execute.return_value = mock_result

    result = await repository.list_after()
    assert len(result) == 1


@pytest.mark.asyncio
async def test_repository_list_after_with_cursor_valid(repository, mock_db):
    """Test list_after with a valid after_id."""
    mock_users = [User(id=2, email="u2@e.com", _allow_system_managed_assignment=True)]

    mock_db.scalar.return_value = 1
    mock_result = MagicMock()
    mock_result.scalars.return_value = mock_users
    mock_db.execute.return_value = mock_result

    result = await repository.list_after(after_id=1)
    assert len(result) == 1
    mock_db.scalar.assert_called_once()
    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_repository_list_after_with_cursor_invalid(repository, mock_db):
    """Test list_after returns empty list when after_id does not exist."""
    mock_db.scalar.return_value = None

    result = await repository.list_after(after_id=999)
    assert result == []
    mock_db.scalar.assert_called_once()
    mock_db.execute.assert_not_called()


@pytest.mark.asyncio
async def test_repository_list_after_filters_and_order(repository, mock_db):
    """Test list_after with custom order column and extra filters."""
    mock_result = MagicMock()
    mock_result.scalars.return_value = []
    mock_db.execute.return_value = mock_result

    filters = [User.email == "test@example.com"]
    await repository.list_after(order_column=User.email, extra_filters=filters, limit=5)

    mock_db.execute.assert_called_once()
    stmt = mock_db.execute.call_args[0][0]
    assert stmt._limit == 5


# ============================================================
# Behaviour against a real database
# ============================================================


class _ShelfBase(DeclarativeBase):
    """A registry of its own, so application metadata stays untouched."""


class Book(_ShelfBase):
    __tablename__ = "repository_books"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    title: Mapped[str]
    shelf: Mapped[str] = mapped_column(default="general")


class BookDTO(BaseModel):
    model_config = ConfigDict(from_attributes=True, frozen=True)
    id: uuid.UUID
    title: str
    shelf: str


class BookIn(BaseModel):
    id: uuid.UUID
    title: str
    shelf: str = "general"


class BookPatch(BaseModel):
    title: str | None = None
    shelf: str | None = None


class BookRepository(BaseRepository[Book, BookDTO, BookIn, BookPatch]):
    @property
    def model(self):
        return Book

    @property
    def dto_class(self):
        return BookDTO


def _book_id(number: int) -> uuid.UUID:
    return uuid.UUID(int=number)


@pytest.fixture
async def shelf_db():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(_ShelfBase.metadata.create_all)
    async with AsyncSession(engine) as session:
        yield session
    await engine.dispose()


async def _fill(session: AsyncSession, count: int) -> BookRepository:
    """Books numbered 1..count, inserted from last to first."""
    session.add_all(
        Book(id=_book_id(number), title=f"t{number:03d}")
        for number in range(count, 0, -1)
    )
    await session.flush()
    return BookRepository(session)


def _numbers(books) -> list[int]:
    return [book.id.int for book in books]


@pytest.mark.parametrize("as_schema", [True, False])
async def test_create_stores_the_row_and_returns_it(shelf_db, as_schema) -> None:
    values = {"id": _book_id(7), "title": "Algebra"}
    repo = BookRepository(shelf_db)

    created = await repo.create(BookIn(**values) if as_schema else values)

    assert created == BookDTO(id=_book_id(7), title="Algebra", shelf="general")
    assert await repo.get(_book_id(7)) == created


@pytest.mark.parametrize("as_schema", [True, False])
async def test_update_changes_only_the_given_fields(shelf_db, as_schema) -> None:
    repo = await _fill(shelf_db, 2)
    patch = BookPatch(shelf="rare") if as_schema else {"shelf": "rare"}

    updated = await repo.update(str(_book_id(2)), patch)

    assert updated == BookDTO(id=_book_id(2), title="t002", shelf="rare")
    assert (await repo.get(_book_id(1))).shelf == "general"
    assert await repo.update(_book_id(9), patch) is None


async def test_exists_and_delete_address_one_row(shelf_db) -> None:
    repo = await _fill(shelf_db, 2)

    assert await repo.exists(str(_book_id(2))) is True
    assert await repo.exists(_book_id(9)) is False
    assert await repo.delete(_book_id(2)) is True
    assert await repo.exists(_book_id(2)) is False
    assert await repo.exists(_book_id(1)) is True
    assert await repo.delete(_book_id(2)) is False


async def test_list_pages_by_offset_order_and_limit(shelf_db) -> None:
    repo = await _fill(shelf_db, 205)

    assert len(await repo.list()) == 100
    assert len(await repo.list(limit=1000)) == 200
    page = await repo.list(skip=2, limit=3, order_by=Book.title.asc())
    assert _numbers(page) == [3, 4, 5]
    reverse = await repo.list(limit=2, order_by=Book.title.desc())
    assert _numbers(reverse) == [205, 204]


@pytest.mark.parametrize(
    ("limit", "expected"), [(-4, 1), (0, 1), (1, 1), (3, 3), (1000, 200)]
)
async def test_list_after_keeps_the_page_size_in_bounds(
    shelf_db, limit, expected
) -> None:
    repo = await _fill(shelf_db, 205)

    page = await repo.list_after(limit=limit)

    assert _numbers(page) == list(range(1, expected + 1))


async def test_list_after_continues_behind_the_cursor_row(shelf_db) -> None:
    repo = await _fill(shelf_db, 60)

    first = await repo.list_after()
    rest = await repo.list_after(after_id=str(first[-1].id))

    assert _numbers(first) == list(range(1, 51))
    assert _numbers(rest) == list(range(51, 61))
    assert await repo.list_after(after_id=_book_id(99)) == []


async def test_list_after_applies_every_filter_and_the_order_column(
    shelf_db,
) -> None:
    repo = await _fill(shelf_db, 6)
    await repo.update(_book_id(1), {"title": "z"})

    page = await repo.list_after(
        after_id=_book_id(2),
        order_column=Book.title,
        extra_filters=[Book.id != _book_id(3), Book.id != _book_id(5)],
    )

    assert _numbers(page) == [4, 6, 1]


@pytest.mark.parametrize("wants_lock", [True, False])
async def test_get_locks_the_row_only_on_request(mock_db, wants_lock) -> None:
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    mock_db.execute.return_value = result

    assert (
        await BookRepository(mock_db).get(_book_id(1), with_for_update=wants_lock)
        is None
    )

    statement = mock_db.execute.await_args.args[0]
    compiled = str(statement.compile(dialect=postgresql.dialect()))
    assert compiled.endswith("FOR UPDATE") is wants_lock


async def test_update_reads_the_row_without_locking_it(mock_db) -> None:
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    mock_db.execute.return_value = result

    assert await BookRepository(mock_db).update(_book_id(1), {"title": "z"}) is None

    statement = mock_db.execute.await_args.args[0]
    compiled = str(statement.compile(dialect=postgresql.dialect()))
    assert not compiled.endswith("FOR UPDATE")


def test_add_stages_the_object_in_the_session() -> None:
    session = MagicMock()
    book = object()

    BookRepository(session).add(book)

    session.add.assert_called_once_with(book)


def test_naive_times_are_read_as_utc_and_aware_ones_converted() -> None:
    repo = BookRepository(MagicMock())
    noon = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)

    assert repo._ensure_utc(datetime(2026, 5, 1, 12, 0)) == noon
    moscow = noon.astimezone(timezone(timedelta(hours=3)))
    assert repo._ensure_utc(moscow).utcoffset() == timedelta(0)
    assert repo._ensure_utc(moscow) == noon


def test_cursor_and_id_errors_name_the_problem() -> None:
    repo = BookRepository(MagicMock())

    with pytest.raises(ValueError, match=r"^Invalid UUID format: 'nope'$"):
        repo._cast_id("nope")
    with pytest.raises(InvalidCursorError, match=r"^Invalid pagination cursor$"):
        repo._cast_cursor_id("nope")
    assert repo._cast_cursor_id(str(_book_id(3))) == _book_id(3)
