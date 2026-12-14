import { redirect } from "next/navigation";
import { NewProject } from "@/components/c1/new-project";
import { legacyTapHref, readSource, workspaceLocation, workspace, type StudioSearch } from "@/components/c1/navigation";

export default async function NewContentProject({searchParams}: {searchParams: Promise<StudioSearch>}) {
  const source = readSource(await searchParams);
  const legacy = legacyTapHref(source, "/new");
  if (legacy) redirect(legacy);
  if (!source.card) redirect(workspace);
  const fromA2 = source.origin === "workspace-a2";
  const location = {...workspaceLocation(source), card: fromA2 || source.scope === "card" ? source.card : undefined};
  return <NewProject location={location} card={source.card} collection={source.view === "library"} fromA2={fromA2}/>;
}
