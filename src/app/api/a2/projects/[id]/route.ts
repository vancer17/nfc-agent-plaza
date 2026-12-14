import { contentJson, endpoint, identity } from "@/server/a2/http";
import { projectContext } from "@/server/c1/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return endpoint(async () => {
    const { owner } = identity(request);
    const cardId = new URL(request.url).searchParams.get("cardId");
    return contentJson(request, projectContext(owner, (await context.params).id, cardId));
  });
}
