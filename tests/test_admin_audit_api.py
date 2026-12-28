from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import pytest

import app.models as models
from app.api.admin.audit import list_audit_logs
from app.auth.security import get_password_hash
from app.services.audit_service import SecureAuditService
from app.services.data_access import batch_log_data_access, log_data_access
from tests.conftest import call_injected

pytestmark = pytest.mark.asyncio(loop_scope="session")


async def test_list_audit_logs_as_admin(root_client, user_factory, db_session):
    # Create an admin user with properly hashed password
    password = "StrongAdminPass123!"
    hashed = await get_password_hash(password)
    admin = await user_factory(
        role="admin", email="admin-audit@example.com", hashed_password=hashed
    )

    # Login to get token
    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": admin.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert login_response.status_code == 200
    token = login_response.cookies.get("access_token_v2")

    # Create some audit logs
    log1 = models.DataAccessLog(
        actor_user_id=admin.id,
        resource_type="user",
        resource_id="1",
        action="view",
        context={"foo": "bar"},
        created_at=datetime.now(UTC),
    )
    db_session.add(log1)
    await db_session.commit()

    # Test GET /api/v1/admin/audit
    response = await root_client.get(
        "/api/v1/admin/audit",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )

    assert response.status_code == 200
    data = response.json()
    assert "items" in data
    assert "total" in data
    assert data["total"] >= 1
    assert any(item["actor_user_id"] == str(admin.id) for item in data["items"])


@pytest.mark.parametrize("role", ["student", "teacher"])
async def test_list_audit_logs_forbidden_for_non_admin(root_client, user_factory, role):
    password = "StudentPass123!"
    hashed = await get_password_hash(password)
    student = await user_factory(
        role=role, email=f"{role}-audit@example.com", hashed_password=hashed
    )

    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": student.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login_response.cookies.get("access_token_v2")

    response = await root_client.get(
        "/api/v1/admin/audit", headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == 403


async def test_list_audit_logs_filtering(root_client, user_factory, db_session):
    password = "FilterPass123!"
    hashed = await get_password_hash(password)
    admin = await user_factory(
        role="admin", email="admin-filter@example.com", hashed_password=hashed
    )
    user_subject = await user_factory(role="student", email="subject@example.com")

    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": admin.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login_response.cookies.get("access_token_v2")

    # Create logs with different attributes
    log_action = models.DataAccessLog(
        actor_user_id=admin.id,
        action="data.view",
        resource_type="profile",
        created_at=datetime.now(UTC),
    )
    log_subject = models.DataAccessLog(
        actor_user_id=admin.id,
        subject_user_id=user_subject.id,
        action="view",
        resource_type="user",
        created_at=datetime.now(UTC),
    )
    db_session.add_all([log_action, log_subject])
    await db_session.commit()

    # Filter by action
    response = await root_client.get(
        "/api/v1/admin/audit?action=data.view",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )
    assert response.status_code == 200
    assert all(item["action"] == "data.view" for item in response.json()["items"])

    # Filter by subject_id
    response = await root_client.get(
        f"/api/v1/admin/audit?subject_id={user_subject.id}",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )
    assert response.status_code == 200
    assert all(
        item["subject_user_id"] == str(user_subject.id)
        for item in response.json()["items"]
    )


async def test_unfiltered_list_shows_a_row_whose_action_is_no_filter_choice(
    root_client, user_factory, db_session
):
    """A stored row stays in the list when the filter does not offer its action."""
    password = uuid4().hex + "Aa1!"
    admin = await user_factory(
        role="admin",
        email="admin-old-row@example.com",
        hashed_password=await get_password_hash(password),
    )
    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": admin.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login_response.cookies.get("access_token_v2")
    db_session.add(
        models.DataAccessLog(
            actor_user_id=admin.id,
            action="users.delete",
            resource_type="profile",
            created_at=datetime.now(UTC),
        )
    )
    await db_session.commit()

    response = await root_client.get(
        f"/api/v1/admin/audit?actor_id={admin.id}",
        headers={"Authorization": f"Bearer {token}", "X-Query-Budget": "15"},
    )

    assert response.status_code == 200
    assert "users.delete" in [item["action"] for item in response.json()["items"]]


async def test_list_audit_logs_pagination(root_client, user_factory, db_session):
    password = "PaginationPass123!"
    hashed = await get_password_hash(password)
    admin = await user_factory(
        role="admin", email="admin-pagination@example.com", hashed_password=hashed
    )

    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": admin.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login_response.cookies.get("access_token_v2")

    # Create multiple logs
    for i in range(5):
        db_session.add(
            models.DataAccessLog(
                actor_user_id=admin.id,
                action=f"action_{i}",
                resource_type="profile",
                created_at=datetime.now(UTC),
            )
        )
    await db_session.commit()

    # Test limit
    response = await root_client.get(
        "/api/v1/admin/audit?limit=2&resource_type=profile",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )
    assert response.status_code == 200
    assert len(response.json()["items"]) == 2

    # Test offset
    response = await root_client.get(
        "/api/v1/admin/audit?offset=3&resource_type=profile",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )
    assert response.status_code == 200
    # There should be exactly 2 logs left if total is 5 and offset is 3
    assert len(response.json()["items"]) == 2


async def test_list_audit_logs_actor_filtering(root_client, user_factory, db_session):
    password = "ActorPass123!"
    hashed = await get_password_hash(password)
    admin = await user_factory(
        role="admin", email="admin-actor@example.com", hashed_password=hashed
    )
    actor_user = await user_factory(role="student", email="actor-test@example.com")

    login_response = await root_client.post(
        "/api/v1/auth/login",
        data={"username": admin.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login_response.cookies.get("access_token_v2")

    # Create a log with a specific actor
    log = models.DataAccessLog(
        actor_user_id=actor_user.id,
        action="actor_action",
        resource_type="actor_test",
        created_at=datetime.now(UTC),
    )
    db_session.add(log)
    await db_session.commit()

    # Filter by actor_id
    response = await root_client.get(
        f"/api/v1/admin/audit?actor_id={actor_user.id}",
        headers={
            "Authorization": f"Bearer {token}",
            "X-Query-Budget": "15",
        },
    )
    assert response.status_code == 200
    data = response.json()
    assert len(data["items"]) >= 1
    assert all(item["actor_user_id"] == str(actor_user.id) for item in data["items"])
    # This also covers the verify_integrity call in the loop
    assert "is_valid" in data["items"][0]


@pytest.mark.parametrize("writer", ["single", "batch"])
async def test_admin_audit_verifies_active_access_writer_output(
    writer: str, db_session, user_factory, monkeypatch
):
    secure_audit = SecureAuditService(signing_key=b"synthetic-admin-runtime-audit-key")
    monkeypatch.setattr(
        "app.services.audit_service.get_secure_audit_service",
        lambda: secure_audit,
    )
    admin = await user_factory(role="admin")
    actor = await user_factory(role="student")
    subject = await user_factory(role="student")
    resource_id = f"sec03-admin-{writer}-{uuid4()}"
    request = SimpleNamespace(
        client=SimpleNamespace(host="192.0.2.10"),
        headers={"user-agent": "synthetic-admin-audit-agent"},
    )
    context = {"field": "synthetic"}

    if writer == "single":
        await log_data_access(
            db_session,
            actor_user_id=actor.id,
            subject_user_id=subject.id,
            resource_type="profile",
            resource_id=resource_id,
            action="read",
            context=context,
            request=request,
            commit=False,
        )
    else:
        await batch_log_data_access(
            db_session,
            entries=[
                {
                    "actor_user_id": actor.id,
                    "subject_user_id": subject.id,
                    "resource_type": "profile",
                    "resource_id": resource_id,
                    "action": "read",
                    "context": context,
                }
            ],
            request=request,
            commit=False,
        )
    await db_session.flush()

    response = await call_injected(
        list_audit_logs,
        limit=50,
        offset=0,
        actor_id=actor.id,
        subject_id=None,
        resource_type="profile",
        action="read",
        _=admin,
        provides={
            "AsyncDatabaseSession": db_session,
            "SecureAuditService": secure_audit,
        },
    )

    item = next(item for item in response.items if item.resource_id == resource_id)
    assert item.is_valid is True
    assert item.signature_scheme == "canonical_v2"
    assert {"id", "context", "user_agent"}.issubset(item.authenticated_fields)
    assert {"actor_name", "subject_name"}.issubset(item.unauthenticated_fields)
    assert item.context == context
    assert item.user_agent == "synthetic-admin-audit-agent"
