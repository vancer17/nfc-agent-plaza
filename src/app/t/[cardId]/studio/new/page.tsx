import { NewProject } from "@/components/c1/new-project";
import { readSource, type StudioSearch } from "@/components/c1/navigation";

export default async function NewCustomerProject({ params, searchParams }: { params: Promise<{ cardId: string }>; searchParams: Promise<StudioSearch> }) {
  const [{ cardId }, query] = await Promise.all([params, searchParams]);
  const card = cardId.toUpperCase();
  const source = readSource(query);
  return <NewProject location={{ surface: "tap", card, returnJob: source.returnJob, basePath: "/t/" + encodeURIComponent(card) }} card={card} collection={source.view === "library"} fromA2 />;
}
