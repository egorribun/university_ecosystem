"""Trusted staging RUM ingestion."""

from __future__ import annotations

from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Annotated

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from app.api.deps import get_current_user_from_dishka
from app.core.config import settings
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models.cwv import CwvObservation
from app.models.users import User
from app.schemas.cwv import (
    CwvEnvelopeRequest,
    CwvEnvelopeResponse,
    CwvObservationAccepted,
    CwvObservationRequest,
)
from app.services.cwv import (
    CwvConfigurationError,
    CwvEnvelopeError,
    CwvOriginError,
    CwvRumBinding,
    build_observation,
    issue_envelope,
    renew_envelope,
)

router = APIRouter(prefix="/cwv", tags=["field-performance"])

# Keep request-time retention work bounded. The daily cleanup task handles any
# remaining expired rows outside the ingestion request's critical path.
_CWV_INGEST_RETENTION_BATCH_SIZE = 500


def _binding() -> CwvRumBinding:
    return CwvRumBinding(
        enabled=settings.cwv_rum_enabled,
        signing_secret=settings.cwv_rum_signing_secret.get_secret_value(),
        release_sha=settings.cwv_release_sha,
        frontend_image_digest=settings.cwv_frontend_image_digest,
        deployment_run_id=settings.cwv_deployment_run_id,
        deployment_run_attempt=settings.cwv_deployment_run_attempt,
        deployment_url=settings.cwv_deployment_url,
        allowed_origins=tuple(
            item.strip()
            for item in settings.cwv_allowed_origins.split(",")
            if item.strip()
        ),
        envelope_ttl_seconds=settings.cwv_envelope_ttl_seconds,
    )


def _manual_tester_principal(current_user: User) -> str:
    eligible = {
        item.strip()
        for item in settings.cwv_manual_tester_user_ids.get_secret_value().split(",")
        if item.strip()
    }
    principal = str(current_user.id)
    if principal not in eligible:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="CWV request rejected",
        )
    return principal


def _verified_session_id(request: Request) -> str:
    """Return the authenticated session's JTI rather than raw X-Session-ID."""
    active_session = getattr(request.state, "active_session", None)
    jti = getattr(active_session, "jti", None)
    if not isinstance(jti, str) or not jti.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authenticated session required",
        )
    return jti.strip()


def _raise_contract_error(exc: ValueError) -> None:
    if isinstance(exc, CwvConfigurationError):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="CWV collection unavailable",
        ) from exc
    if isinstance(exc, CwvOriginError):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="CWV request rejected"
        ) from exc
    raise HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Invalid CWV evidence"
    ) from exc


@router.post(
    "/envelope",
    deprecated=True,
    response_model=CwvEnvelopeResponse,
    dependencies=[Depends(sensitive_route_limit(limit=5, window_sec=60))],
)
async def create_cwv_envelope(
    payload: CwvEnvelopeRequest,
    request: Request,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> CwvEnvelopeResponse:
    collector_principal_id = _manual_tester_principal(current_user)
    session_id = _verified_session_id(request)
    try:
        if payload.renewal_envelope is None:
            envelope, expires_at = issue_envelope(
                _binding(),
                origin=request.headers.get("origin"),
                pathname=payload.pathname,
                device_class=payload.device_class,
                collector_principal_id=collector_principal_id,
                gateway_session_id=session_id,
            )
        else:
            envelope, expires_at = renew_envelope(
                _binding(),
                token=payload.renewal_envelope,
                origin=request.headers.get("origin"),
                pathname=payload.pathname,
                device_class=payload.device_class,
                collector_principal_id=collector_principal_id,
                gateway_session_id=session_id,
            )
    except (CwvConfigurationError, CwvOriginError, CwvEnvelopeError) as exc:
        _raise_contract_error(exc)
    return CwvEnvelopeResponse(envelope=envelope, expires_at=expires_at)


@router.post(
    "/observations",
    deprecated=True,
    response_model=CwvObservationAccepted,
    status_code=status.HTTP_202_ACCEPTED,
    dependencies=[Depends(sensitive_route_limit(limit=15, window_sec=60))],
)
@inject
async def ingest_cwv_observation(
    payload: CwvObservationRequest,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> CwvObservationAccepted:
    collector_principal_id = _manual_tester_principal(current_user)
    session_id = _verified_session_id(request)
    try:
        trusted = build_observation(
            _binding(),
            token=payload.envelope,
            origin=request.headers.get("origin"),
            collector_principal_id=collector_principal_id,
            gateway_session_id=session_id,
            metric=payload.metric,
            value=payload.value,
        )
    except (CwvConfigurationError, CwvOriginError, CwvEnvelopeError) as exc:
        _raise_contract_error(exc)
    stored = asdict(trusted)
    stored.pop("automated")
    stored.pop("final")
    stored["sampling_bucket"] = trusted.observed_at.replace(
        minute=0, second=0, microsecond=0
    )
    retention_cutoff = datetime.now(UTC) - timedelta(days=settings.cwv_retention_days)
    expired_ids = (
        select(CwvObservation.id)
        .where(CwvObservation.created_at < retention_cutoff)
        .order_by(CwvObservation.created_at, CwvObservation.id)
        .limit(_CWV_INGEST_RETENTION_BATCH_SIZE)
    )
    await db.execute(delete(CwvObservation).where(CwvObservation.id.in_(expired_ids)))
    db.add(CwvObservation(**stored))
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="CWV observation already accepted",
        ) from exc
    return CwvObservationAccepted(metric_id=trusted.metric_id)
