import { getHistory, patchHistory, deleteHistory } from "@/server/b1/chat-history-http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return getHistory(request);
}
export async function PATCH(request: Request) {
  return patchHistory(request);
}
export async function DELETE(request: Request) {
  return deleteHistory(request);
}
