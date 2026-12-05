import { createFileRoute, notFound } from "@tanstack/react-router";
import { LandingScreen, landingHead } from "@/features/landing";
import { i18n } from "@/shared/i18n/config";

const isSupportedLocale = (lang: string): boolean =>
  (i18n.languages as readonly string[]).includes(lang);

export const Route = createFileRoute("/$lang/")({
  beforeLoad: ({ params }) => {
    if (!isSupportedLocale(params.lang)) {
      throw notFound();
    }
  },
  head: ({ params }) =>
    isSupportedLocale(params.lang)
      ? landingHead(params.lang)
      : { meta: [], links: [], scripts: [] },
  component: Home,
});

function Home() {
  const { lang } = Route.useParams();
  return <LandingScreen lang={lang} />;
}
