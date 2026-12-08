import type { Result } from "better-result";
import { formatAlert, type AlertEvent, type ChannelOf, type DeliveryFailed } from "@tiny-uptime/core";
import { deliverJson } from "./send";
import { clip } from "./text";

/** Sidetone's limits: a webhook title is at most 80 characters and a page's body at most 2,000. */
const TITLE_MAX = 80;
const BODY_MAX = 2000;

/**
 * Pages through a Sidetone service connected to an on-call group. The incident id is the dedup key, so the outage
 * opens one page, reminders and escalations merge into it, and the recovery resolves it. Sidetone keeps ringing until
 * someone acknowledges, so the page itself is the reminder.
 *
 * A slow response, or any outage on a channel set to `low`, pages as `low`: one ordinary alert, no ringing. A test sends a `low` page and resolves it at once,
 * so trying the channel wakes nobody.
 */
export async function sendSidetone(channel: ChannelOf<"sidetone">, event: AlertEvent): Promise<Result<void, DeliveryFailed>> {
  const message = formatAlert(event, channel.language);
  const dedupKey = clip(event.incident.id, 200);
  if (event.kind === "resolved" && !event.test) {
    return deliverJson(channel.url, { action: "resolve", dedupKey, body: clip(message.body, BODY_MAX) });
  }
  const page = await deliverJson(channel.url, {
    title: clip(`${message.emoji} ${message.title}`, TITLE_MAX),
    body: clip(message.body, BODY_MAX),
    dedupKey,
    urgency: event.slow || event.test || channel.urgency === "low" ? "low" : "high",
    ...(event.link ? { url: event.link } : {}),
  });
  if (page.isErr() || !event.test) return page;
  return deliverJson(channel.url, { action: "resolve", dedupKey, body: clip(message.body, BODY_MAX) });
}
