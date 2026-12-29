from fastapi import APIRouter

from .audit import router as audit_router

router = APIRouter(prefix="/admin", tags=["admin"])
router.include_router(audit_router)
