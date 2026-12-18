import { contentJson, endpoint, identity } from "@/server/a2/http";
import { listProjects } from "@/server/c1/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return endpoint(() => {
    const { owner, cookie, merchantOwner } = identity(request, true);
    const index = listProjects(owner, new URL(request.url).searchParams.get("cardId"), merchantOwner);
    return contentJson(request, index, { headers: cookie ? { "Set-Cookie": cookie } : undefined });
  });
}
