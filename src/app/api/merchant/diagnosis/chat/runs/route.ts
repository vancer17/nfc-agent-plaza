import { postRuns, getRuns } from "@/server/b1/chat-runs-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  return postRuns(request);
}
export async function GET(request: Request) {
  return getRuns(request);
}
