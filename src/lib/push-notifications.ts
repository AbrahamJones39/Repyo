import { db } from "@/lib/db";

const EXPO_PUSH_API = "https://exp.host/--/api/v2/push";
const REQUEST_TIMEOUT_MS = 4000;
/** Expo recommends waiting about 15 minutes before reading a push receipt. */
const RECEIPT_DELAY_MS = 15 * 60_000;
const MAX_MESSAGES = 100;
const MAX_RECEIPTS = 1000;

type ExpoResult = {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
};

export function isExpoPushToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 200 &&
    /^Expo(nent)?PushToken\[[^[\]\s]+\]$/.test(value)
  );
}

async function expoPost<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${EXPO_PUSH_API}/${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Expo push ${path} failed (${response.status})`);
  const { data } = (await response.json()) as { data?: T };
  if (!data) throw new Error(`Expo push ${path} returned no data`);
  return data;
}

/**
 * Send an alert to every phone a rep is signed in on. Never throws, so a push
 * problem cannot block routing.
 *
 * Shown on the lock screen and relayed by Expo and Apple: pass generic copy
 * only. No facility, patient, or device identifiers.
 */
export async function sendPushToUser(params: {
  userId: string;
  requestId: string;
  title: string;
  body: string;
  /** Only this phone, instead of every phone the rep is signed in on. */
  token?: string;
}): Promise<void> {
  try {
    const devices = await db.pushDevice.findMany({
      where: {
        userId: params.userId,
        ...(params.token ? { token: params.token } : {}),
        user: {
          role: "REP",
          disabledAt: null,
          accountState: { in: ["REGISTERED", "VERIFIED"] },
        },
      },
      orderBy: { updatedAt: "desc" },
      take: MAX_MESSAGES,
      select: { id: true, token: true },
    });
    if (devices.length === 0) return;

    const tickets = await expoPost<ExpoResult[]>(
      "send",
      devices.map(({ token }) => ({
        to: token,
        title: params.title,
        body: params.body,
        data: { requestId: params.requestId },
        sound: "default",
        priority: "high",
        channelId: "default",
      }))
    );

    const now = new Date();
    await Promise.all(
      devices.map(async ({ id }, index) => {
        const ticket = tickets[index];
        if (ticket?.status === "ok" && ticket.id) {
          await db.pushDevice.updateMany({
            where: { id },
            data: { lastTicketId: ticket.id, lastTicketAt: now },
          });
        } else if (ticket?.details?.error === "DeviceNotRegistered") {
          await db.pushDevice.deleteMany({ where: { id } });
        } else {
          console.error("Push rejected:", ticket?.details?.error ?? "unknown error");
        }
      })
    );
  } catch (error) {
    console.error("Push send failed:", error instanceof Error ? error.message : "unknown error");
  }
}

/**
 * Alerts sent while a rep was signed out never reached this phone, so remind
 * them about requests still waiting. One alert, however many are waiting.
 */
export async function sendWaitingRequestsPush(userId: string, token: string): Promise<void> {
  const waiting = await db.serviceRequest.findMany({
    where: {
      assignedRepId: userId,
      status: "REQUESTING",
      acknowledgedAt: null,
      accessEnabled: true,
      scheduledAt: { gt: new Date() },
    },
    orderBy: { scheduledAt: "asc" },
    select: { id: true },
  });
  if (waiting.length === 0) return;

  await sendPushToUser({
    userId,
    token,
    requestId: waiting[0].id,
    title: waiting.length === 1 ? "Request waiting for you" : `${waiting.length} requests waiting for you`,
    body: "Sent while you were signed out. Open GoRepYo to respond.",
  });
}

/**
 * Read delivery receipts for earlier pushes. Drops phones that no longer accept
 * alerts and logs credential problems, which only show up here.
 */
export async function checkPushReceipts(): Promise<void> {
  const devices = await db.pushDevice.findMany({
    where: {
      lastTicketId: { not: null },
      lastTicketAt: { lte: new Date(Date.now() - RECEIPT_DELAY_MS) },
    },
    orderBy: { lastTicketAt: "asc" },
    take: MAX_RECEIPTS,
    select: { lastTicketId: true },
  });
  const ticketIds = devices.flatMap(({ lastTicketId }) => lastTicketId ?? []);
  if (ticketIds.length === 0) return;

  const receipts = await expoPost<Record<string, ExpoResult>>("getReceipts", { ids: ticketIds });

  const unregistered: string[] = [];
  for (const ticketId of ticketIds) {
    const receipt = receipts[ticketId];
    if (receipt?.status !== "error") continue;
    if (receipt.details?.error === "DeviceNotRegistered") {
      unregistered.push(ticketId);
    } else {
      console.error("Push not delivered:", receipt.details?.error ?? "unknown error");
    }
  }

  // Matching on the ticket leaves alone any phone that got a newer push meanwhile.
  await db.pushDevice.deleteMany({ where: { lastTicketId: { in: unregistered } } });
  await db.pushDevice.updateMany({
    where: { lastTicketId: { in: ticketIds } },
    data: { lastTicketId: null, lastTicketAt: null },
  });
}
