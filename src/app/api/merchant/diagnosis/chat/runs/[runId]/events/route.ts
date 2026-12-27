import { getEvents } from "@/server/b1/chat-events-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  const { runId } = await ctx.params;
  return getEvents(request, runId);
}
