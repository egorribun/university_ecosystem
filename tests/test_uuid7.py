import datetime

from app.utils.uuid_v7 import generate_uuid7


def test_uuid7_edge_cases():
    # 1. dt with timezone
    dt_aware = datetime.datetime(2026, 1, 1, 12, 0, 0, tzinfo=datetime.UTC)
    u_aware = generate_uuid7(dt=dt_aware)
    assert u_aware.version == 7
    assert u_aware.int >> 80 == int(dt_aware.timestamp() * 1000)

    # 2. dt without timezone (naive)
    dt_naive = datetime.datetime(2026, 1, 1, 12, 0, 0)
    u_naive = generate_uuid7(dt=dt_naive)
    assert u_naive.version == 7
