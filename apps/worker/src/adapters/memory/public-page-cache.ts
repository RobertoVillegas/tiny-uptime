import type { PublicStatusPage } from "@tiny-uptime/contracts";
import type { PublicPageCache } from "@tiny-uptime/core";

const TTL_MS = 5 * 60_000;
/** A 90-day page weighs tens of kilobytes, so this stays at a few megabytes of the object's 128. */
const MAX_PAGES = 50;

/** Lives in the Durable Object's memory: it starts empty whenever the object does. */
export class MemoryPublicPages implements PublicPageCache {
  private readonly pages = new Map<string, { page: PublicStatusPage; until: number }>();

  get(key: string): PublicStatusPage | null {
    const entry = this.pages.get(key);
    return entry && entry.until > Date.now() ? entry.page : null;
  }

  /** Drops the oldest page when full, so a crawler following every bar cannot grow it. */
  set(key: string, page: PublicStatusPage): void {
    this.pages.delete(key);
    const oldest = this.pages.keys().next().value;
    if (this.pages.size >= MAX_PAGES && oldest !== undefined) this.pages.delete(oldest);
    this.pages.set(key, { page, until: Date.now() + TTL_MS });
  }

  clear(): void {
    this.pages.clear();
  }
}
