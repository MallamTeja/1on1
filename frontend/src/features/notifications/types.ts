/**
 * Notification wire shapes, mirrored from backend/.../dto/NotificationDtos.java
 * and the two enums in backend/.../entity/. Field names are copied, not
 * paraphrased: Jackson serializes the record component names verbatim.
 */

// Every constant of entity/NotificationType.java, in its order, so an exhaustive Record over it fails to compile when the backend adds one.
export type NotificationType =
  // Social kinds — only NEW_FOLLOWER and NEW_LIKE have an emitter today, the rest are in the CHECK list ahead of their features.
  | "NEW_FOLLOWER"
  | "NEW_COMMENT"
  | "NEW_LIKE"
  | "REPOST"
  | "MENTION"
  | "NEW_MESSAGE"
  // Booking lifecycle kinds — emitted by SessionBookingService on every transition.
  | "SESSION_REQUESTED"
  | "SESSION_ACCEPTED"
  | "SESSION_REJECTED"
  | "SESSION_RESCHEDULED"
  | "SESSION_REMINDER"
  | "SESSION_CANCELLED"
  | "SESSION_COMPLETED"
  // Payment kinds — no emitter yet, kept so the tray can still render one if it arrives.
  | "PAYMENT_CONFIRMED"
  | "REFUND_PROCESSED"
  // Earned kinds — no emitter yet.
  | "CERTIFICATE_ISSUED"
  | "BADGE_AWARDED"
  // System kinds — no emitter yet.
  | "AI_TASK_COMPLETE"
  | "MODERATION_ACTION";

// entity/NotificationEntityType.java — the "what does this point at" half of the FK-free polymorphic pointer; drives the item's link.
export type NotificationEntityType =
  // Each constant verbatim; the column has no CHECK, so the enum is the only guard and the client must match its spelling exactly.
  | "USER"
  | "POST"
  | "COMMENT"
  | "BOOKING"
  | "PAYMENT"
  | "MESSAGE"
  | "MEETING"
  | "CERTIFICATION"
  | "BADGE"
  | "REVIEW"
  // 1on1 addition: peer 1's offerings can be a notification target (ck_notification_entity_type).
  | "OFFERING"
  // 1on1 addition (wave 6, migration 0060): NEW_MESSAGE points at the DM thread.
  | "CONVERSATION";

// NotificationDtos.NotificationResponse — the single shape both the REST tray and the STOMP push carry, so one renderer serves both.
export type NotificationResponse = {
  // UUID of the row; the path variable for POST /api/notifications/{id}/read.
  id: string;
  // Picks the sentence the item renders.
  notificationType: NotificationType;
  // Nullable: a system notification has no human actor.
  actorId: string | null;
  // Nullable on the entity, so a pointer-less notification must still render.
  entityType: NotificationEntityType | null;
  // The target's id; may dangle by design (a deleted post), so it only ever builds a link, never a fetch.
  entityId: string | null;
  // Render snapshot (actorName, actorUsername, sessionTitle, *Excerpt); `unknown` values because emitters, not a schema, decide the keys.
  payload: Record<string, unknown>;
  // Derived server-side from readAt != null; the field that drives unread styling.
  read: boolean;
  // ISO instant, null while unread.
  readAt: string | null;
  // ISO instant; feeds the relative "2h" label.
  createdAt: string;
};

// NotificationDtos.MarkAllReadResponse — how many rows the read-all flipped; the UI doesn't need it beyond typing the call.
/** 1on1's keyset envelope (same as the feed's): no totals, an opaque cursor. */
export type NotificationPage = {
  content: NotificationResponse[];
  size: number;
  hasNext: boolean;
  nextCursor: string | null;
};

export type MarkAllReadResponse = {
  // Java `int`, a plain JSON number.
  marked: number;
};
