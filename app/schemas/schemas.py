"""Backwards-compatible aggregate of the generated API schemas.

The schemas themselves live in the domain modules imported below.  This
module stays because 75 call sites import from it, 56 of them through the
``from app.schemas import schemas`` module-object form, and because the
OpenAPI contract is generated from these names.
"""

from __future__ import annotations

from app.schemas.admin import (
    AuditLogListOut,
    AuditLogOut,
)
from app.schemas.common import (
    BaseModel,
    OrmModel,
)
from app.schemas.events import (
    EventAttendanceCreate,
    EventAttendanceOut,
    EventCreate,
    EventFileOut,
    EventOut,
    EventTicketOut,
    EventUpdate,
    PaginatedEvents,
)
from app.schemas.grades import (
    GradeCreate,
    GradeOut,
    GradeUpdate,
)
from app.schemas.groups import (
    GroupOut,
)
from app.schemas.identity import (
    ActiveSessionOut,
    EmailChangeTokenCreate,
    ForgotPasswordIn,
    MfaChallengeOut,
    MfaFactorStatusOut,
    MfaTotpEnrollmentOut,
    PasswordChangeOut,
    PasswordResetTokenCreate,
    RecoveryCodesGenerateOut,
    RecoveryCodeVerifyIn,
    ResetPasswordIn,
    SessionBulkRevokeOut,
    SessionSigningKeyOut,
    Token,
    UserEmailChangeIn,
    UserEmailConfirmIn,
    UserMfaMethodsOut,
    UserPasswordChangeIn,
)
from app.schemas.news import (
    NewsCommentCreate,
    NewsCommentOut,
    NewsCommentUpdate,
    NewsCreate,
    NewsInteractionsOut,
    NewsOut,
    NewsUpdate,
    PaginatedNews,
)
from app.schemas.notification_delivery import (
    NotificationOut,
    NotificationsListOut,
)
from app.schemas.schedule import (
    MyScheduleOut,
    ScheduleBase,
    ScheduleCreate,
    ScheduleOut,
    ScheduleUpdate,
    TeacherAccountOut,
    TeacherLinkCreate,
    TeacherLinkOut,
    UnlinkedTeacherOut,
)
from app.schemas.stories import (
    StoryCreate,
    StoryOut,
    StoryUpdate,
)
from app.schemas.users import (
    DataDeletionOut,
    DataDeletionRequest,
    DataExportOut,
    TokenWithProfile,
    UserAdminUpdate,
    UserBase,
    UserCreate,
    UserEducationBase,
    UserOut,
    UserPreferencesBase,
    UserProfileBase,
    UserProfileFullFlattened,
    UserProfilePublicFlattened,
    UserProfileUpdate,
    UserPublicOut,
    UserSearchFilter,
)

__all__ = [
    "ActiveSessionOut",
    "AuditLogListOut",
    "AuditLogOut",
    "BaseModel",
    "DataDeletionOut",
    "DataDeletionRequest",
    "DataExportOut",
    "EmailChangeTokenCreate",
    "EventAttendanceCreate",
    "EventAttendanceOut",
    "EventCreate",
    "EventFileOut",
    "EventOut",
    "EventTicketOut",
    "EventUpdate",
    "ForgotPasswordIn",
    "GradeCreate",
    "GradeOut",
    "GradeUpdate",
    "GroupOut",
    "MfaChallengeOut",
    "MfaFactorStatusOut",
    "MfaTotpEnrollmentOut",
    "MyScheduleOut",
    "NewsCommentCreate",
    "NewsCommentOut",
    "NewsCommentUpdate",
    "NewsCreate",
    "NewsInteractionsOut",
    "NewsOut",
    "NewsUpdate",
    "NotificationOut",
    "NotificationsListOut",
    "OrmModel",
    "PaginatedEvents",
    "PaginatedNews",
    "PasswordChangeOut",
    "PasswordResetTokenCreate",
    "RecoveryCodeVerifyIn",
    "RecoveryCodesGenerateOut",
    "ResetPasswordIn",
    "ScheduleBase",
    "ScheduleCreate",
    "ScheduleOut",
    "ScheduleUpdate",
    "SessionBulkRevokeOut",
    "SessionSigningKeyOut",
    "StoryCreate",
    "StoryOut",
    "StoryUpdate",
    "TeacherAccountOut",
    "TeacherLinkCreate",
    "TeacherLinkOut",
    "Token",
    "TokenWithProfile",
    "UnlinkedTeacherOut",
    "UserAdminUpdate",
    "UserBase",
    "UserCreate",
    "UserEducationBase",
    "UserEmailChangeIn",
    "UserEmailConfirmIn",
    "UserMfaMethodsOut",
    "UserOut",
    "UserPasswordChangeIn",
    "UserPreferencesBase",
    "UserProfileBase",
    "UserProfileFullFlattened",
    "UserProfilePublicFlattened",
    "UserProfileUpdate",
    "UserPublicOut",
    "UserSearchFilter",
]
