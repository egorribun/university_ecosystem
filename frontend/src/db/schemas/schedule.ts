import type { RxJsonSchema } from "rxdb"

export interface ScheduleDoc {
  id: string
  group_id: string
  subject: string
  teacher?: string
  room?: string
  building?: string
  weekday: string
  start_time: string
  end_time: string
  parity?: string
  lesson_type?: string
  updated_at?: string
}

/** Part of the persisted storage name, so purges can address the collection without building the schema. */
export const SCHEDULE_SCHEMA_VERSION = 0

/** Built when a database opens rather than when the module loads. */
export function createScheduleSchema(): RxJsonSchema<ScheduleDoc> {
  return {
    version: SCHEDULE_SCHEMA_VERSION,
    primaryKey: "id",
    type: "object",
    properties: {
      id: { type: "string", maxLength: 100 },
      group_id: { type: "string", maxLength: 100 },
      subject: { type: "string" },
      teacher: { type: "string" },
      room: { type: "string" },
      building: { type: "string" },
      weekday: { type: "string", maxLength: 20 },
      start_time: { type: "string" },
      end_time: { type: "string" },
      parity: { type: "string" },
      lesson_type: { type: "string" },
      updated_at: { type: "string" },
    },
    required: ["id", "group_id", "subject", "weekday", "start_time", "end_time"],
    indexes: ["group_id", "weekday", ["group_id", "weekday"]],
  }
}
