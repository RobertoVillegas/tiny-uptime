import type { StatusLanguage } from "@tiny-uptime/contracts";
import type { AlertEvent } from "./incident";

/** How an alert reads to people, for every channel that is not the raw webhook. */
export type AlertMessage = {
  /** `down` covers reminders and escalations of an outage; `slow` the same for a latency incident. */
  tone: "down" | "slow" | "up" | "test";
  /** A heading without decoration: "Site is down". */
  title: string;
  /** The emoji `text` starts with, for subjects and titles that want one. */
  emoji: string;
  /** One line for chat channels, worded and decorated as OpenUptime's: "🔴 Site is down — HTTP 503". */
  text: string;
  /** A few plain lines with the details, for email and other long-form channels. */
  body: string;
};

const EMOJI = { down: "🔴", slow: "🟡", up: "✅", test: "🔔" } as const;

/** The languages an alert can be worded in; the same ones status pages use. */
export type AlertLanguage = StatusLanguage;

/** Every sentence an alert can say, per language. */
const WORDS = {
  en: {
    testTitle: "Test alert from tiny-uptime",
    testText: "this channel is connected.",
    testBody: "This channel is connected. When a monitor goes down or recovers, you get a message like this one here.",
    isDown: "is down",
    isSlow: "is responding slowly",
    stillDown: "is still down",
    stillSlow: "is still responding slowly",
    openedDown: "The monitor failed its consecutive checks, so an incident was opened.",
    openedSlow: "The monitor responded slower than its threshold on several checks in a row, so an incident was opened.",
    reminderText: (count: number) => `and nobody has acknowledged it — reminder ${count}`,
    reminderBody: (count: number) => `Nobody has acknowledged this incident yet. This is reminder ${count}.`,
    escalatedText: "and nobody has acknowledged it — escalated to you",
    escalatedBody: "Nobody acknowledged this incident in time, so it was escalated to this channel.",
    recovered: "has recovered",
    backToNormal: "is back to normal",
    resolvedDown: "Checks are passing again and the incident is resolved.",
    resolvedSlow: "Responses are within the threshold again and the incident is resolved.",
    viewIncident: "View incident",
    monitor: "Monitor",
    target: "Target",
    cause: "Cause",
    started: "Started",
    downtime: "Downtime",
    slowFor: "Slow for",
    resolved: "Resolved",
  },
  es: {
    testTitle: "Alerta de prueba de tiny-uptime",
    testText: "este canal está conectado.",
    testBody: "Este canal está conectado. Cuando un monitor se caiga o se recupere, te llegará aquí un mensaje como este.",
    isDown: "está caído",
    isSlow: "responde lento",
    stillDown: "sigue caído",
    stillSlow: "sigue respondiendo lento",
    openedDown: "El monitor falló sus chequeos consecutivos y se abrió un incidente.",
    openedSlow: "El monitor respondió más lento que su umbral en varios chequeos seguidos y se abrió un incidente.",
    reminderText: (count: number) => `y nadie lo ha atendido — recordatorio ${count}`,
    reminderBody: (count: number) => `Nadie ha atendido este incidente. Este es el recordatorio ${count}.`,
    escalatedText: "y nadie lo ha atendido — se escaló a ti",
    escalatedBody: "Nadie atendió este incidente a tiempo y se escaló a este canal.",
    recovered: "ya se recuperó",
    backToNormal: "ya responde normal",
    resolvedDown: "Los chequeos vuelven a pasar y el incidente se resolvió.",
    resolvedSlow: "Las respuestas volvieron a estar dentro del umbral y el incidente se resolvió.",
    viewIncident: "Ver incidente",
    monitor: "Monitor",
    target: "Destino",
    cause: "Causa",
    started: "Inicio",
    downtime: "Caído durante",
    slowFor: "Lento durante",
    resolved: "Resuelto",
  },
} satisfies Record<AlertLanguage, unknown>;

/** Mirrors OpenUptime's wording in English, so people who switch read the same alerts. */
export function formatAlert(event: AlertEvent, language: AlertLanguage = "en"): AlertMessage {
  const w = WORDS[language];
  if (event.test) {
    const title = w.testTitle;
    return { tone: "test", title, emoji: EMOJI.test, text: `${EMOJI.test} ${title} — ${w.testText}`, body: w.testBody };
  }
  const name = event.monitor.name;
  const state = event.slow ? w.isSlow : w.isDown;
  const still = event.slow ? w.stillSlow : w.stillDown;
  const tone = event.kind === "resolved" ? "up" : event.slow ? "slow" : "down";
  let title: string;
  let emoji: string = EMOJI[tone];
  let text: string;
  let intro: string;
  switch (event.kind) {
    case "opened":
      title = `${name} ${state}`;
      text = `${emoji} ${title} — ${event.incident.title}`;
      intro = event.slow ? w.openedSlow : w.openedDown;
      break;
    case "reminder":
      title = `${name} ${still}`;
      emoji = "⏰";
      text = `${emoji} ${title} ${w.reminderText(event.count ?? 1)}`;
      intro = w.reminderBody(event.count ?? 1);
      break;
    case "escalated":
      title = `${name} ${still}`;
      emoji = "🚨";
      text = `${emoji} ${title} ${w.escalatedText}`;
      intro = w.escalatedBody;
      break;
    case "resolved":
      title = `${name} ${event.slow ? w.backToNormal : w.recovered}`;
      text = `${emoji} ${title}`;
      intro = event.slow ? w.resolvedSlow : w.resolvedDown;
      break;
  }
  const link = event.link ? ["", `${w.viewIncident}: ${event.link}`] : [];
  return { tone, title, emoji, text, body: [intro, "", ...rows(event, w), ...link].join("\n") };
}

function rows(event: AlertEvent, w: (typeof WORDS)[AlertLanguage]): string[] {
  const { incident, monitor } = event;
  const out = [`${w.monitor}: ${monitor.name}`];
  if (monitor.target) out.push(`${w.target}: ${monitor.target}`);
  if (event.kind !== "resolved") out.push(`${w.cause}: ${incident.title}`);
  out.push(`${w.started}: ${utc(incident.startedAt)}`);
  if (incident.resolvedAt !== null) {
    out.push(`${event.slow ? w.slowFor : w.downtime}: ${duration(incident.resolvedAt - incident.startedAt)}`);
    out.push(`${w.resolved}: ${utc(incident.resolvedAt)}`);
  }
  return out;
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Minutes, at least one, then hours and minutes: "4 min", "2 h 5 min". */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}
