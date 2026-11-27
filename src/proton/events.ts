import { call, id as protonId, type Tokens } from "./api";

// Proton's event stream, as go-proton-api reads it (event.go, event_types.go):
// /core/v4/events/latest gives the current position, and /core/v4/events/<id>
// what changed after it. Proton pushes nothing to third parties.

export const EVENT_DELETE = 0;
export const EVENT_CREATE = 1;
const REFRESH_MAIL = 1;

export type MessageEvent = { ID: string; Action: number; Message?: { LabelIDs?: string[] } };
export type EventPage = { EventID: string; More: number; Refresh: number; Messages?: MessageEvent[] };

export async function latestEventId(tokens: Tokens): Promise<string> {
  return (await call<{ EventID: string }>(tokens, "GET", "/core/v4/events/latest")).EventID;
}

export function eventsAfter(tokens: Tokens, eventId: string): Promise<EventPage> {
  return call<EventPage>(tokens, "GET", `/core/v4/events/${protonId(eventId)}`);
}

// Proton sets Refresh when it can no longer replay what changed: the client
// has to start over from the latest position.
export const mustResync = (page: EventPage) => (page.Refresh & REFRESH_MAIL) !== 0;
