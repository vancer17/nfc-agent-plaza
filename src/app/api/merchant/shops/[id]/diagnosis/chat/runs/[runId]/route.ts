import { deleteRun } from "@/server/b1/chat-run-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function DELETE(request: Request, ctx: { params: Promise<{ id: string; runId: string }> }) {
  const { id, runId } = await ctx.params;
  return deleteRun(request, runId, id);
}
