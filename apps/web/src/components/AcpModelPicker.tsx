import { useEffect, useMemo, useState } from "react";
import { Popover } from "radix-ui";
import { Bot, Check, ChevronDown, Search, Settings2, X } from "lucide-react";
import {
  acpPreset,
  type AcpConfigOptionDto,
  type AcpProfileDto
} from "@llm-chat/contracts";
import { PopoverLayer } from "../lib/motion";
import { t, useLocale } from "../lib/i18n";
import { navigate, routes } from "../lib/router";
import { AcpModelBrandIcon } from "./chat/ModelBrandIcon";
import { Highlight, literalSearchPattern } from "./Highlight";
import { useSearchNavigation } from "./useSearchNavigation";

export function findAcpConfigOption(
  options: AcpConfigOptionDto[] | undefined,
  category: string
): AcpConfigOptionDto | undefined {
  return options?.find((item) => item.category === category || item.id === category);
}

/**
 * Shared ACP model chooser aligned 1:1 with ModelPicker:
 * - appearance="icon" renders the 44x44 .model-trigger icon button in Composer
 * - appearance="field" renders the .model-field-trigger control in AcpAgentEditor
 */
export function AcpModelPicker({
  profile,
  option,
  value,
  defaultValue = null,
  disabled = false,
  onChange,
  label,
  description,
  emptyLabel,
  appearance = "field"
}: {
  profile: AcpProfileDto | undefined;
  option: AcpConfigOptionDto | undefined;
  value: string | null;
  defaultValue?: string | null;
  disabled?: boolean;
  onChange: (value: string | null) => void;
  label: string;
  description?: string | undefined;
  emptyLabel?: string | undefined;
  appearance?: "icon" | "field";
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const changeOpen = (next: boolean) => { setOpen(next); if (next) setQuery(""); };
  useEffect(() => { if (disabled) changeOpen(false); }, [disabled]);

  const touchLayout = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
  const choices = option?.options ?? [];
  const inheritedValue = defaultValue || option?.currentValue || null;
  const inheritedChoice = inheritedValue ? choices.find((item) => item.value === inheritedValue) : undefined;
  const inheritedModelName = inheritedChoice?.name ?? inheritedValue;
  const inheritedSubtext = inheritedChoice?.description || inheritedValue;
  const effectiveValue = value || inheritedValue;
  const effectiveChoice = effectiveValue ? choices.find((item) => item.value === effectiveValue) : undefined;
  const effectiveModelName = effectiveChoice?.name ?? effectiveValue;
  const effectiveSubtext = effectiveChoice?.description || effectiveValue;
  const effectiveName = effectiveModelName ?? profile?.name ?? label;
  const inheritanceLabel = emptyLabel ?? (defaultValue !== null ? t("dialogs.follow_agent_2") : t("acp.follow_backend_default"));
  const unavailable = Boolean(profile && !profile.enabled);
  const fieldPrimaryLabel = value === null ? (inheritedModelName ?? inheritanceLabel) : effectiveName;
  const fieldSubtext = value === null ? inheritedSubtext : effectiveSubtext;
  const fieldSubLabel = [
    fieldSubtext && fieldSubtext !== fieldPrimaryLabel ? fieldSubtext : null,
    unavailable ? t("SettingsView.unavailable") : null
  ].filter(Boolean).join(" · ");
  const currentHeaderText = effectiveModelName
    ? t("ModelPicker.current_model", {
        value1: unavailable ? `${effectiveModelName} · ${t("SettingsView.unavailable")}` : effectiveModelName
      })
    : null;

  const filtered = useMemo(() => {
    const pattern = literalSearchPattern(query);
    if (!pattern) return choices;
    return choices.filter((choice) =>
      [choice.name, choice.value, choice.description ?? "", profile?.name ?? ""]
        .some((text) => text.search(pattern) >= 0)
    );
  }, [choices, query, profile?.name]);

  const choose = (id: string) => {
    onChange(id === "empty" ? null : id);
    changeOpen(false);
  };

  const navigation = useSearchNavigation({
    ids: [...(!query.trim() ? ["empty"] : []), ...filtered.map((item) => item.value)],
    query,
    open,
    selectedId: value === null ? "empty" : value,
    onSelect: choose
  });

  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={appearance === "icon" ? "model-trigger" : "model-field-trigger"}
          disabled={disabled}
          aria-label={label}
          title={effectiveName}
        >
          <AcpModelBrandIcon modelKey={effectiveValue} displayName={effectiveName} preset={profile?.preset} />
          {appearance === "field" ? (
            <>
              <span className="model-field-value">
                <span>{fieldPrimaryLabel}</span>
                {fieldSubLabel ? <small>{fieldSubLabel}</small> : null}
              </span>
              {value === null && inheritedModelName ? (
                <span className="tag model-option-tag" title={inheritanceLabel}>{t("ModelPicker.default_tag")}</span>
              ) : null}
              <ChevronDown size={16} aria-hidden="true" />
            </>
          ) : null}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="picker-popover model-picker-popover"
          aria-label={label}
          aria-hidden={!open || undefined}
          inert={!open}
          data-searching={Boolean(query.trim()) || undefined}
          side={appearance === "icon" ? "top" : "bottom"}
          align="start"
          sideOffset={10}
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            if (document.querySelector('.model-picker-popover[data-state="open"]')) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            if (touchLayout) event.preventDefault();
          }}
        >
          <PopoverLayer open={open} onClose={() => changeOpen(false)} />
          <header>
            <div>
              <strong>{label}</strong>
              {currentHeaderText ? (
                <span className="model-picker-current" title={currentHeaderText}>{currentHeaderText}</span>
              ) : (
                <span>{description ?? (profile ? `${profile.name} · ACP` : t("acp.select_profile"))}</span>
              )}
            </div>
            <button
              type="button"
              className="icon-button"
              onClick={() => changeOpen(false)}
              aria-label={t("ModelPicker.close_model_picker")}
            >
              <X size={15} />
            </button>
          </header>
          {choices.length > 0 ? (
            <label className="search-field">
              <Search size={15} aria-hidden="true" />
              <input
                {...navigation.inputProps}
                autoFocus={!touchLayout}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("ModelPicker.search_models_connections_or_protocols")}
                aria-label={t("ModelPicker.search_models")}
              />
            </label>
          ) : null}
          <div className="picker-list" id={navigation.listId} role="listbox" aria-label={label}>
            {!query.trim() || !filtered.length ? (
              <button
                type="button"
                {...navigation.optionProps("empty")}
                tabIndex={query.trim() ? 0 : -1}
                aria-selected={value === null}
                className="model-option"
                data-selected={value === null || undefined}
                onClick={() => choose("empty")}
              >
                {inheritedModelName ? (
                  <AcpModelBrandIcon modelKey={inheritedValue} displayName={inheritedModelName} preset={profile?.preset} />
                ) : (
                  <Bot size={18} aria-hidden="true" />
                )}
                <span>
                  <strong>{inheritedModelName ?? inheritanceLabel}</strong>
                  {inheritedModelName ? (
                    inheritedSubtext ? <small>{inheritedSubtext}</small> : null
                  ) : profile?.name ? (
                    <small>{profile.name}</small>
                  ) : null}
                </span>
                <span className="model-option-trail">
                  {inheritedModelName ? (
                    <span className="tag model-option-tag" title={inheritanceLabel}>{t("ModelPicker.default_tag")}</span>
                  ) : null}
                  {value === null ? <Check size={15} aria-hidden="true" /> : null}
                </span>
              </button>
            ) : null}
            {filtered.length > 0 ? (
              <section className="model-group">
                <h3>
                  <span>{profile?.name ?? "ACP"}</span>
                  {profile ? <small>{acpPreset(profile.preset).label}</small> : null}
                </h3>
                {filtered.map((choice) => (
                  <button
                    type="button"
                    {...navigation.optionProps(choice.value)}
                    aria-selected={value === choice.value}
                    className="model-option"
                    key={choice.value}
                    data-selected={value === choice.value || undefined}
                    onClick={() => choose(choice.value)}
                  >
                    <AcpModelBrandIcon modelKey={choice.value} displayName={choice.name} preset={profile?.preset} />
                    <span>
                      <strong><Highlight text={choice.name} query={query} /></strong>
                      <small><Highlight text={choice.description || choice.value} query={query} /></small>
                    </span>
                    <span className="model-option-trail">
                      {value === choice.value ? <Check size={15} aria-hidden="true" /> : null}
                    </span>
                  </button>
                ))}
              </section>
            ) : choices.length > 0 ? (
              <div className="picker-empty">{t("ModelPicker.no_matching_available_models")}</div>
            ) : (
              <div className="picker-empty">{t("acp.probe_models")}</div>
            )}
          </div>
          <button
            type="button"
            className="picker-footer"
            onClick={() => {
              changeOpen(false);
              navigate(routes.settings("connections"));
            }}
          >
            <Settings2 size={15} aria-hidden="true" />
            {t("ModelPicker.manage_connections_and_models")}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
