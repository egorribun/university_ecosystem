import assert from "node:assert/strict"

// The chat notification producer and the message-deletion paths must agree on the
// type, dedupe key and link of every entry a message creates, so deleting the
// message finds exactly its entries. Those values live in one backend module and
// the producer must use them at each site. A pin names the file it reads
// ("keys" is app/core/chat_notification_keys.py, "producer" is
// app/services/chat/notification_service.py), the exact text it requires and the
// drift its negative control applies.

// A match may not cross into the next notification call.
const WITHIN_CALL = String.raw`(?:(?!create_notifications_for_users\()[\s\S])*?`
const WITHIN_DEF = String.raw`(?:(?!\ndef )[\s\S])*?`

export const GENERIC_ENTRY_PINS = [
  {
    name: "the generic entry type is chat.message",
    file: "keys",
    pattern: /^CHAT_MESSAGE_NOTIFICATION_TYPE = "chat\.message"$/mu,
    drift: [
      'CHAT_MESSAGE_NOTIFICATION_TYPE = "chat.message"',
      'CHAT_MESSAGE_NOTIFICATION_TYPE = "chat"',
    ],
  },
  {
    name: "the generic entry key is chat-message:<message id>",
    file: "keys",
    pattern: new RegExp(
      String.raw`def chat_message_dedupe_key\(message_id: uuid\.UUID\) -> str:${WITHIN_DEF}\n    return f"chat-message:\{message_id\}"\n`,
      "u"
    ),
    drift: ['return f"chat-message:{message_id}"', 'return f"chat-message-{message_id}"'],
  },
  {
    name: "every entry links to /messenger/<chat id>",
    file: "keys",
    pattern: new RegExp(
      String.raw`def chat_notification_url\(chat_id: uuid\.UUID\) -> str:${WITHIN_DEF}\n    return f"/messenger/\{chat_id\}"\n`,
      "u"
    ),
    drift: ['return f"/messenger/{chat_id}"', 'return f"/chat/{chat_id}"'],
  },
  {
    name: "the producer imports the shared constants and helpers",
    file: "producer",
    pattern:
      /from app\.core\.chat_notification_keys import \(\s*CHAT_MESSAGE_NOTIFICATION_TYPE,\s*CHAT_REPLY_NOTIFICATION_TYPE,\s*chat_message_dedupe_key,\s*chat_notification_url,\s*chat_reply_dedupe_key,\s*\)/u,
    drift: ["    chat_notification_url,\n", ""],
  },
  {
    name: "the producer keys the generic entry with the shared helper",
    file: "producer",
    pattern: /^\s+generic_key = chat_message_dedupe_key\(message\.id\)$/mu,
    drift: [
      "generic_key = chat_message_dedupe_key(message.id)",
      'generic_key = f"chat-message:{message.id}"',
    ],
  },
  {
    name: "the generic site uses the shared type, link and key before its topic and outbox push",
    file: "producer",
    pattern: new RegExp(
      String.raw`type=CHAT_MESSAGE_NOTIFICATION_TYPE,\s*url=chat_notification_url\(message\.chat_id\),${WITHIN_CALL}dedupe_key=generic_key,${WITHIN_CALL}topic="chat\.message\.created",\s*push_via_outbox_only=True`,
      "u"
    ),
    drift: ["type=CHAT_MESSAGE_NOTIFICATION_TYPE,", 'type="chat.message",'],
  },
  {
    name: "the generic site links through the shared helper",
    file: "producer",
    pattern: new RegExp(
      String.raw`type=CHAT_MESSAGE_NOTIFICATION_TYPE,\s*url=chat_notification_url\(message\.chat_id\),`,
      "u"
    ),
    drift: [
      "type=CHAT_MESSAGE_NOTIFICATION_TYPE,\n                    url=chat_notification_url(message.chat_id),",
      'type=CHAT_MESSAGE_NOTIFICATION_TYPE,\n                    url=f"/messenger/{message.chat_id}",',
    ],
  },
  {
    name: "the producer keeps no literal copy of a shared type, key or link",
    file: "producer",
    absent: /type="chat\.(?:message|reply)"|_key = f"chat-|dedupe_key=f"|url=f"\/messenger\//u,
    drift: ["type=CHAT_REPLY_NOTIFICATION_TYPE,", 'type="chat.reply",'],
  },
]

export const REPLY_ENTRY_PINS = [
  {
    name: "the reply entry type is chat.reply",
    file: "keys",
    pattern: /^CHAT_REPLY_NOTIFICATION_TYPE = "chat\.reply"$/mu,
    drift: ['CHAT_REPLY_NOTIFICATION_TYPE = "chat.reply"', 'CHAT_REPLY_NOTIFICATION_TYPE = "chat"'],
  },
  {
    name: "the reply entry key is chat-reply:<message id>",
    file: "keys",
    pattern: new RegExp(
      String.raw`def chat_reply_dedupe_key\(message_id: uuid\.UUID\) -> str:${WITHIN_DEF}\n    return f"chat-reply:\{message_id\}"\n`,
      "u"
    ),
    drift: ['return f"chat-reply:{message_id}"', 'return f"chat-reply-{message_id}"'],
  },
  {
    name: "the producer keys the reply entry with the shared helper",
    file: "producer",
    pattern: /^\s+reply_key = chat_reply_dedupe_key\(message\.id\)$/mu,
    drift: [
      "reply_key = chat_reply_dedupe_key(message.id)",
      'reply_key = f"chat-reply:{message.id}"',
    ],
  },
  {
    name: "the reply site uses the shared type, link and key before its topic and outbox push",
    file: "producer",
    pattern: new RegExp(
      String.raw`type=CHAT_REPLY_NOTIFICATION_TYPE,\s*url=chat_notification_url\(message\.chat_id\),${WITHIN_CALL}dedupe_key=reply_key,${WITHIN_CALL}topic="chat\.message\.created",\s*push_via_outbox_only=True`,
      "u"
    ),
    drift: ["type=CHAT_REPLY_NOTIFICATION_TYPE,", 'type="chat.reply",'],
  },
  {
    name: "the reply site links through the shared helper",
    file: "producer",
    pattern: new RegExp(
      String.raw`type=CHAT_REPLY_NOTIFICATION_TYPE,\s*url=chat_notification_url\(message\.chat_id\),`,
      "u"
    ),
    drift: [
      "type=CHAT_REPLY_NOTIFICATION_TYPE,\n                    url=chat_notification_url(message.chat_id),",
      'type=CHAT_REPLY_NOTIFICATION_TYPE,\n                    url=f"/messenger/{message.chat_id}",',
    ],
  },
]

/** Require every pin of the set in the file it names. */
export function assertChatNotificationPins(pins, sources) {
  for (const pin of pins) {
    const source = sources[pin.file]
    assert.equal(typeof source, "string", `${pin.name}: the ${pin.file} source is read`)
    if (pin.absent) assert.doesNotMatch(source, pin.absent, pin.name)
    else assert.match(source, pin.pattern, pin.name)
  }
}

/** Negative control: each pin must fail once its own text drifts. */
export function assertChatNotificationPinsRejectDrift(pins, sources) {
  for (const pin of pins) {
    const [from, to] = pin.drift
    const source = sources[pin.file]
    assert.ok(source.includes(from), `${pin.name}: the drifted text exists in the source`)
    assert.notEqual(from, to, `${pin.name}: the drift changes the text`)
    assert.throws(
      () => assertChatNotificationPins([pin], { ...sources, [pin.file]: source.replace(from, to) }),
      assert.AssertionError,
      `${pin.name}: a drifted source must be rejected`
    )
  }
}
