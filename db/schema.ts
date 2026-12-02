import { pgTable, text, jsonb, timestamp, boolean, integer, index } from "drizzle-orm/pg-core";

// One row per conversation. `messages` holds the chat transcript (text, photo thumbnails, SVG illustrations).
export const chats = pgTable(
  "chats",
  {
    id: text().primaryKey(),
    userId: text("user_id").notNull(),
    title: text().notNull().default("New chat"),
    messages: jsonb().notNull().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chats_user_updated_idx").on(t.userId, t.updatedAt)],
);

// Site-wide settings managed from the admin panel (single row with id "config").
export const settings = pgTable("settings", {
  id: text().primaryKey(),
  prompt: text().notNull().default(""),
  banner: text().notNull().default(""),
  paused: boolean().notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Visit counter per signed-in user, shown in the admin panel.
export const visitors = pgTable("visitors", {
  userId: text("user_id").primaryKey(),
  email: text(),
  name: text(),
  visits: integer().notNull().default(0),
  lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
});
