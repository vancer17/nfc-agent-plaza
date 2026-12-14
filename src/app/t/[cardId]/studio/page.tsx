import { readSource, type StudioSearch } from "@/components/c1/navigation";
import { ProjectLibrary } from "@/components/c1/project-library";

export default async function CustomerStudioPage({ params, searchParams }: { params: Promise<{ cardId: string }>; searchParams: Promise<StudioSearch> }) {
  const query = await searchParams;
  const card = (await params).cardId.toUpperCase();
  const source = readSource(query);
  return <ProjectLibrary key={card} location={{ surface: "tap", card, returnJob: source.returnJob, basePath: "/t/" + encodeURIComponent(card) }} fromA2 />;
}
