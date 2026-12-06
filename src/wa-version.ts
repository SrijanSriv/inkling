import { fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from "baileys";

/** WhatsApp turns away clients older than its minimum with 405 ("client too old"), and Baileys' own version file
 * went missing (404), which left its stale bundled version: from 2026-12-06 every connection was refused, for the
 * assistant and linked personal accounts alike. Ask web.whatsapp.com for its current revision first. */
export async function currentWaVersion(): Promise<{ version?: WAVersion }> {
  const web = await fetchLatestWaWebVersion().catch(() => undefined);
  if (web?.isLatest) return { version: web.version };
  return fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
}
