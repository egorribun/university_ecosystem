// Each version is part of its collection's persisted storage name. They are kept apart from the
// schema documents so that purges can address the collections without loading those documents,
// which then stay out of the initial JavaScript.
export const MESSAGES_SCHEMA_VERSION = 0
export const NOTES_SCHEMA_VERSION = 0
export const SCHEDULE_SCHEMA_VERSION = 0
