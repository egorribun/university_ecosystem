from app.models.notifications import Notification


def test_notification_repository_properties(db_session):
    from app.repositories.notification_repository import NotificationRepository

    repo = NotificationRepository(db_session)
    assert isinstance(repo, NotificationRepository)
    assert repo.model == Notification
    assert repo.db is db_session
