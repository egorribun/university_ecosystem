"""What the backend still does for the chat socket that ws-hub serves.

app/api/ws/
├── connection_manager.py — publishes chat frames on NATS
├── presence.py           — REST presence fields, membership cache invalidation
├── serializers.py        — the wire shape of a chat message
└── ticket.py             — POST /ws/ticket, the one-time upgrade ticket
"""
