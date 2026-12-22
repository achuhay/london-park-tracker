import { Link } from "wouter";
import { CITIES, CITY_SLUGS } from "@shared/cities";
import { useCity } from "@/hooks/use-city";

/** London | Edinburgh links. `onDark` is for the green brand header; otherwise it floats over the map. */
export function CitySwitcher({ onDark = false, className = "" }: { onDark?: boolean; className?: string }) {
  const current = useCity();
  return (
    <nav
      aria-label="Choose a city"
      className={`inline-flex gap-0.5 rounded-lg p-0.5 text-xs font-semibold ${
        onDark ? "bg-black/25" : "bg-background/95 backdrop-blur-sm border border-border shadow-lg"
      } ${className}`}
    >
      {CITY_SLUGS.map((slug) => {
        const active = slug === current.slug;
        const colours = onDark
          ? active ? "bg-[#F5EDD9] text-[#25391D]" : "text-[#F5EDD9]/75 hover:text-[#F5EDD9] hover:bg-white/10"
          : active ? "bg-[#25391D] text-[#F5EDD9]" : "text-muted-foreground hover:text-foreground hover:bg-muted/50";
        return (
          <Link
            key={slug}
            href={CITIES[slug].path}
            aria-current={active ? "page" : undefined}
            className={`flex items-center justify-center rounded-md px-2 md:px-2.5 py-1.5 leading-none transition-colors ${onDark ? "flex-1" : ""} ${colours}`}
          >
            {CITIES[slug].name}
          </Link>
        );
      })}
    </nav>
  );
}
