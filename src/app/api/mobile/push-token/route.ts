import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { isExpoPushToken, sendWaitingRequestsPush } from "@/lib/push-notifications";

const tokenSchema = z.string().refine(isExpoPushToken);
const registerSchema = z.object({
  token: tokenSchema,
  platform: z.enum(["ios", "android"]),
});
const removeSchema = z.object({ token: tokenSchema });

async function repUserId() {
  const session = await auth();
  return session?.user?.role === "REP" ? session.user.id : null;
}

/** Register this phone for the signed-in rep's alerts. */
export async function POST(request: Request) {
  const userId = await repUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = registerSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed" }, { status: 400 });
  }

  const { token, platform } = parsed.data;
  const existing = await db.pushDevice.findUnique({ where: { token }, select: { userId: true } });
  // A phone belongs to whoever signed in on it last.
  await db.pushDevice.upsert({
    where: { token },
    create: { token, platform, userId },
    update: { platform, userId },
  });

  // Signing out removes the phone, so this is a fresh sign-in, not an app launch.
  if (existing?.userId !== userId) {
    await sendWaitingRequestsPush(userId, token).catch((error) =>
      console.error("Waiting request push failed:", error)
    );
  }
  return NextResponse.json({ success: true });
}

/** Stop alerts on this phone when the rep signs out. */
export async function DELETE(request: Request) {
  const userId = await repUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = removeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed" }, { status: 400 });
  }

  await db.pushDevice.deleteMany({ where: { token: parsed.data.token, userId } });
  return NextResponse.json({ success: true });
}
