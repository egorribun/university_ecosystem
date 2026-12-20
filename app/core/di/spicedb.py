"""SpiceDB Dishka DI provider.

The PermissionChecker is REQUEST-scoped because it holds per-call context. It
receives the process-wide gRPC channel owned by ``app.core.spicedb`` - the same
channel the ``/healthz`` diagnostics probe uses - so a request after a
successful probe reuses an already connected HTTP/2 channel instead of opening
a second one and paying its handshake inside the 2 s call deadline. Nothing
warms the channel at startup: the first caller that needs it opens it.
"""

from __future__ import annotations

import grpc.aio
from dishka import Provider, Scope, provide

from app.auth.rbac import PermissionChecker
from app.core.spicedb import acquire_shared_spicedb_channel


class SpiceDBProvider(Provider):
    """Provides the shared SpiceDB gRPC channel and a request-scoped PermissionChecker.

    Channel ownership:
    - ``app.core.spicedb`` opens the channel lazily, once per process, for the
      first caller (``/healthz`` probe, request or relationship writer).
    - Every caller shares it through HTTP/2 stream multiplexing.
    - This provider only borrows it. In the API process
      ``close_global_spicedb_channel`` in the lifespan shutdown is the single
      closer, and it runs after the Dishka container has been closed.
    """

    @provide(scope=Scope.APP)
    async def spicedb_channel(self) -> grpc.aio.Channel:
        """Borrow the process-wide async gRPC channel; never close it here."""
        return await acquire_shared_spicedb_channel()

    @provide(scope=Scope.REQUEST)
    def provide_permission_checker(
        self, spicedb_channel: grpc.aio.Channel
    ) -> PermissionChecker:
        """Construct a PermissionChecker for this request using the shared channel.

        Returns:
            PermissionChecker wired to the process-wide gRPC channel.
        """
        return PermissionChecker(spicedb_channel)
