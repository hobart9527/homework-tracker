"use client";

import Link from "next/link";
import { useTranslation } from "@/hooks/useTranslation";
import { SettingsShell } from "@/components/parent/SettingsShell";
import { PrepSettingsCard } from "@/components/parent/PrepSettingsCard";
import type { PrepSettingsValues } from "@/components/parent/prepParentClient";
import type { PrepTrack } from "@/lib/prep/activation";

export type PrepSettingsChild = {
  id: string;
  name: string;
  avatar: string | null;
  prep_enabled: boolean;
  prep_tracks: string[];
  prep_daily_minutes: number;
  prep_weekend_minutes: number | null;
};

export default function PrepSettingsClient({
  children,
}: {
  children: PrepSettingsChild[];
}) {
  const { t } = useTranslation();

  return (
    <SettingsShell
      title={t("parent.prep.settingsTitle")}
      description="按孩子管理 Prep Studio 的开启、备考方向与每日配额。保存只写入被修改的字段。"
      backHref="/settings"
    >
      {children.length === 0 ? (
        <div
          className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-center text-ui-sm text-forest-500"
          data-testid="prep-settings-no-children"
        >
          还没有添加孩子。
          <Link
            href="/children/new"
            className="ml-1 font-medium text-forest-600 underline"
          >
            添加孩子
          </Link>
        </div>
      ) : (
        children.map((child) => {
          const initial: PrepSettingsValues = {
            prepEnabled: child.prep_enabled,
            prepTracks: child.prep_tracks as PrepTrack[],
            prepDailyMinutes: child.prep_daily_minutes,
            prepWeekendMinutes: child.prep_weekend_minutes,
          };
          return (
            <PrepSettingsCard
              key={child.id}
              childId={child.id}
              childName={child.name}
              childAvatar={child.avatar}
              initial={initial}
            />
          );
        })
      )}
    </SettingsShell>
  );
}
