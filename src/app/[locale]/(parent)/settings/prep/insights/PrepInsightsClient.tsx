"use client";

import { useState } from "react";
import Link from "next/link";
import { useTranslation } from "@/hooks/useTranslation";
import { SettingsShell } from "@/components/parent/SettingsShell";
import { PrepInsightsPanel } from "@/components/parent/PrepInsightsPanel";
import { PrepImportDrawer } from "@/components/parent/PrepImportDrawer";

export type PrepInsightsChild = {
  id: string;
  name: string;
  avatar: string | null;
  prep_enabled: boolean;
};

const FOCUS_CLASSES =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600";

export default function PrepInsightsClient({
  children,
  initialChildId,
  maxImportItems,
}: {
  children: PrepInsightsChild[];
  initialChildId: string | null;
  maxImportItems: number;
}) {
  const { t } = useTranslation();
  const [selectedChildId, setSelectedChildId] = useState<string | null>(() => {
    if (initialChildId && children.some((child) => child.id === initialChildId)) {
      return initialChildId;
    }
    return children[0]?.id ?? null;
  });
  const [importOpen, setImportOpen] = useState(false);

  const selectedChild =
    children.find((child) => child.id === selectedChildId) ?? null;

  return (
    <SettingsShell
      title={t("parent.prep.insightsTitle")}
      description="按孩子查看题型正确率、Tier-2 词汇掌握、阅读速度与跳过/猜测的净分影响；只呈现实际记录的数据。"
      backHref="/settings/prep"
    >
      {children.length === 0 ? (
        <div
          className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-center text-ui-sm text-forest-500"
          data-testid="prep-insights-no-children"
        >
          还没有添加孩子。
          <Link href="/children/new" className="ml-1 font-medium text-forest-600 underline">
            添加孩子
          </Link>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {children.length > 1 ? (
              <div className="flex flex-wrap gap-2" role="tablist" aria-label="选择孩子">
                {children.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    role="tab"
                    aria-selected={selectedChildId === child.id}
                    onClick={() => setSelectedChildId(child.id)}
                    data-testid={`insights-child-tab-${child.id}`}
                    className={`rounded-radius-md px-space-4 py-space-2 text-ui-sm font-medium min-h-[44px] transition-colors duration-fast ${FOCUS_CLASSES} ${
                      selectedChildId === child.id
                        ? "bg-forest-500 text-white"
                        : "bg-forest-50 text-forest-600 hover:bg-forest-100"
                    }`}
                  >
                    {child.avatar ? `${child.avatar} ` : ""}
                    {child.name}
                  </button>
                ))}
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              disabled={!selectedChild}
              data-testid="open-import-drawer"
              className={`rounded-radius-md border-2 border-forest-200 px-space-4 py-space-2 text-ui-sm font-medium text-forest-600 min-h-[44px] hover:bg-forest-50 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_CLASSES}`}
            >
              导入错题
            </button>
          </div>

          {selectedChild ? (
            <PrepInsightsPanel
              key={selectedChild.id}
              childId={selectedChild.id}
              childName={selectedChild.name}
            />
          ) : null}

          {selectedChild ? (
            <PrepImportDrawer
              isOpen={importOpen}
              onClose={() => setImportOpen(false)}
              childId={selectedChild.id}
              childName={selectedChild.name}
              maxImportItems={maxImportItems}
            />
          ) : null}
        </>
      )}
    </SettingsShell>
  );
}
