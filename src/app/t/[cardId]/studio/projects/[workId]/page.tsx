import { ProjectPage } from "@/components/c1/project-page";
import { readSource, type StudioSearch } from "@/components/c1/navigation";

export default async function CustomerProjectPage({ params, searchParams }: {
  params: Promise<{ cardId: string; workId: string }>; searchParams: Promise<StudioSearch>;
}) {
  const [{ cardId, workId }, query] = await Promise.all([params, searchParams]);
  const card = cardId.toUpperCase();
  const source = readSource(query);
  return <ProjectPage key={card + "/" + workId} workId={workId} location={{ surface: "tap", card, returnJob: source.returnJob, basePath: "/t/" + encodeURIComponent(card) }} source={source} />;
}
