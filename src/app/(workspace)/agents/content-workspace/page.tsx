import { headers } from "next/headers";
import { requireWorkspace } from "@/server/auth/page";
import { redirect } from "next/navigation";
import { ProjectLibrary } from "@/components/c1/project-library";
import { legacyTapHref, readSource, workspaceContentScope, workspaceLocation, type StudioSearch } from "@/components/c1/navigation";

export default async function ContentWorkspacePage({searchParams}: {searchParams: Promise<StudioSearch>}) {
  const source = readSource(await searchParams);
  const legacy = legacyTapHref(source);
  if (legacy) redirect(legacy);
  if (workspaceContentScope(source) === "merchant") requireWorkspace(await headers(), "/agents/content-workspace", source);
  return <ProjectLibrary key={source.card ?? ""} location={workspaceLocation(source)} fromA2={source.from === "workspace-a2"}/>;
}
