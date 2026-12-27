import { headers } from "next/headers";
import { requireWorkspace } from "@/server/auth/page";
import { redirect } from "next/navigation";
import { ProjectPage } from "@/components/c1/project-page";
import { legacyTapHref, readSource, workspaceContentScope, workspaceLocation, type StudioSearch } from "@/components/c1/navigation";

export default async function ContentProjectPage({params, searchParams}: {
  params: Promise<{workId: string}>;
  searchParams: Promise<StudioSearch>;
}) {
  const [{workId}, query] = await Promise.all([params, searchParams]);
  const source = readSource(query);
  const legacy = legacyTapHref(source, "/projects/" + encodeURIComponent(workId));
  if (legacy) redirect(legacy);
  if (workspaceContentScope(source) === "merchant") requireWorkspace(await headers(), "/agents/content-workspace/projects/" + encodeURIComponent(workId), source);
  return <ProjectPage key={workId} workId={workId} location={workspaceLocation(source)} source={source}/>;
}
