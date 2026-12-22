import { useEffect, useRef, useState } from "react";
import confetti from "canvas-confetti";
import { useGamification } from "@/hooks/use-gamification";
import { useCity } from "@/hooks/use-city";
import { getMilestoneBadges, STREAK_BADGES, LOCAL_LEGEND_TIERS, getActivityBadges } from "@shared/milestones";
import { DEFAULT_CITY, type CitySlug } from "@shared/cities";
import type { GamificationResponse } from "@shared/gamification";

// Badges already celebrated, remembered separately for each city
const storageKey = (city: CitySlug) => "gamification_state" + (city === DEFAULT_CITY ? "" : `.${city}`);

// Build a lookup of all badge ID → { emoji, name, flavour }
function badgeLookup(city: CitySlug): Map<string, { emoji: string; name: string; flavour: string }> {
  const all = [...getMilestoneBadges(city), ...STREAK_BADGES, ...LOCAL_LEGEND_TIERS, ...getActivityBadges(city)];
  return new Map(all.map((b) => [b.id, b]));
}

function collectEarnedIds(data: GamificationResponse): Set<string> {
  const ids = new Set<string>();
  for (const id of data.milestones.earned)      ids.add(id);
  for (const id of data.activityBadges.earned)  ids.add(id);
  for (const row of data.localLegend)           ids.add(`ll_${row.parkId}_${row.currentTier}`);
  return ids;
}

interface PendingBadge {
  emoji: string;
  name: string;
  flavour: string;
  isDethroned?: boolean;
}

export function CelebrationToast() {
  const { data } = useGamification();
  const city = useCity().slug; // fixed for this component's lifetime (App gives each city its own)
  const [queue, setQueue] = useState<PendingBadge[]>([]);
  const [visible, setVisible] = useState(false);
  const hasRun = useRef(false);

  useEffect(() => {
    if (!data || hasRun.current) return;
    hasRun.current = true;

    const allBadges = badgeLookup(city);
    const prev = localStorage.getItem(storageKey(city));
    const currentIds = collectEarnedIds(data);

    if (prev) {
      try {
        const prevData: GamificationResponse = JSON.parse(prev);
        const prevIds = collectEarnedIds(prevData);
        const newBadges: PendingBadge[] = [];

        for (const id of Array.from(currentIds)) {
          if (!prevIds.has(id)) {
            if (id.startsWith("ll_")) {
              // Local Legend badge: ll_{parkId}_{tierId}
              const parts = id.split("_");
              const tierId = parts[parts.length - 1];
              const parkId = parseInt(parts[1]);
              const park = data.localLegend.find(r => r.parkId === parkId);
              const tier = LOCAL_LEGEND_TIERS.find(t => t.id === tierId);
              if (tier && park) {
                newBadges.push({
                  emoji: tier.emoji,
                  name: `${tier.name} — ${park.parkName}`,
                  flavour: tier.flavour,
                });
              }
            } else {
              const badge = allBadges.get(id);
              if (badge) newBadges.push(badge);
            }
          }
        }

        if (newBadges.length > 0) {
          setQueue(newBadges);
          setVisible(true);
        }
      } catch {
        // corrupted storage — reset
      }
    }

    localStorage.setItem(storageKey(city), JSON.stringify(data));
  }, [data]);

  const current = queue[0];

  function dismiss() {
    const rest = queue.slice(1);
    if (rest.length > 0) {
      setQueue(rest);
      triggerConfetti();
    } else {
      setQueue([]);
      setVisible(false);
    }
  }

  function triggerConfetti() {
    confetti({
      particleCount: 120,
      spread: 80,
      origin: { y: 0.4 },
      colors: ["#ffd700", "#ff6b6b", "#4ecdc4", "#45b7d1", "#96ceb4"],
    });
  }

  useEffect(() => {
    if (visible && current && !current.isDethroned) {
      triggerConfetti();
    }
  }, [visible, current?.name]);

  if (!visible || !current) return null;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/50 animate-in fade-in">
      <div className="bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl p-6 max-w-sm w-full text-center space-y-4 animate-in zoom-in-95">
        {queue.length > 1 && (
          <p className="text-xs text-muted-foreground">{queue.length} new badges!</p>
        )}
        <div className="text-6xl">{current.emoji}</div>
        <div>
          <p className="text-xl font-bold">{current.name}</p>
          <p className="text-sm text-muted-foreground mt-1">{current.flavour}</p>
        </div>
        {current.isDethroned ? (
          <p className="text-sm text-amber-600 font-medium">
            Someone's overtaken you. Time to fight back 💪
          </p>
        ) : (
          <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider text-green-600">
            Badge earned!
          </p>
        )}
        <button
          onClick={dismiss}
          className="w-full py-2 bg-primary text-primary-foreground rounded-lg font-semibold text-sm hover:opacity-90 transition"
        >
          {queue.length > 1 ? `Next (${queue.length - 1} more)` : "Sweet!"}
        </button>
      </div>
    </div>
  );
}
