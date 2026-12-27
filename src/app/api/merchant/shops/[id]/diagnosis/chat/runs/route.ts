import { postRuns, getRuns } from "@/server/b1/chat-runs-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return postRuns(request, id);
}
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return getRuns(request, id);
}
