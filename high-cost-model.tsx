import { useMemo, type ReactNode } from "react";
import { useComposer, useSettings } from "@get-bb/plugin-sdk/app";
import "./high-cost-model.css";

export function useHighCostModels(): ReadonlyMap<string, string> {
  const setting = useSettings().values?.highCostModels;
  return useMemo(() => {
    const models = new Map<string, string>();
    if (typeof setting !== "string") return models;
    for (const line of setting.split(/\r?\n/)) {
      const [id, label] = line.split("=", 2).map((part) => part.trim());
      if (id) models.set(id, label || id);
    }
    return models;
  }, [setting]);
}

export function HighCostModelBadge({ children, id }: { children: ReactNode; id?: string }) {
  return <span className="jf-high-cost-model" id={id}>{children}</span>;
}

export function HighCostModelBanner() {
  const models = useHighCostModels();
  const composer = useComposer();
  const model = models.size ? composer.selection?.model : undefined;
  const label = model ? models.get(model) : undefined;
  if (!label) return null;
  return <HighCostModelBadge>High-cost model · {label}</HighCostModelBadge>;
}
