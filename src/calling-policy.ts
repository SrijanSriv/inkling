const allowed = new Set([
  "remember", "forget", "recall", "set_reminder", "list_reminders", "cancel_reminder",
  "list_add", "list_show", "list_update", "date_add", "date_list", "date_remove", "open_link", "recommend",
  "gmail_search", "gmail_read_thread", "gmail_find_email", "gmail_create_draft",
  "calendar_upcoming", "calendar_busy_times", "drive_search", "drive_read", "tasks_list", "tasks_add", "tasks_complete",
  "my_whatsapp_waiting", "my_whatsapp_chat", "voice_more_tools",
]);
export const phoneToolAllowed = (name: string) => allowed.has(name);
