import type { ConnectionDto, ModelDto } from "@llm-chat/contracts";
import { t, useLocale } from "../../lib/i18n";
import { ModelPicker as SharedModelPicker } from "../ModelPicker";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { INHERIT } from "./model";

/** Keep conversation inheritance separate from Agent configuration choices. */
export function ModelPicker({ effectiveModelId, explicitValue, agentModelId, models, connections, disabled, onChange }: {
  effectiveModelId: string | null;
  explicitValue: string;
  agentModelId: string | null;
  models: ModelDto[];
  connections: ConnectionDto[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  useLocale();
  const agentModel = models.find(model => model.id === agentModelId);
  const agentConnection = connections.find(item => item.id === agentModel?.connectionId);
  return <SharedModelPicker value={effectiveModelId} models={models} connections={connections}
    appearance="icon" disabled={disabled} onChange={onChange} label={t("ModelPicker.select_model")}
    description={t("ModelPicker.agents_without_a_default_model_remember_your_selection")}
    emptyOption={{
      label: agentModel?.displayName ?? t("dialogs.follow_agent_2"),
      description: agentModel ? t("dialogs.follow_agent_2") : t("ModelPicker.no_model_configured_for_this_agent"),
      ...(agentModel ? { icon: <ModelBrandIcon model={agentModel} connection={agentConnection} /> } : {}),
      selected: explicitValue === INHERIT,
      onSelect: () => onChange(INHERIT)
    }} />;
}
