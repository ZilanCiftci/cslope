/**
 * The model and effort selector at the bottom of the Assistant panel,
 * beside Send (issue #240): a compact button with the active model's name
 * and its provider, opening a `Menu` of the ticked models grouped by
 * provider, the effort levels of the active model where it takes them,
 * and "Manage models" (File › Assistant settings). The choice is kept in the
 * settings by the main process; the conversation stays when it changes.
 */
import { Fragment, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Menu, MenuHeading, MenuItem, MenuSeparator } from "../../components/ui/Menu";
import { MENU_Z, useMenuDismiss } from "../../components/ui/menu-parts";
import type { AssistantEffort, AssistantSettingsView } from "./protocol";

const MENU_WIDTH = 240;
const EFFORT_LABEL: Record<AssistantEffort, string> = { low: "Low", medium: "Medium", high: "High" };
const EFFORTS: AssistantEffort[] = ["low", "medium", "high"];

export function ModelSelector({
  settings,
  disabled,
  onSelect,
  onManage,
}: {
  settings: AssistantSettingsView;
  /** While an answer runs: the model of a turn stays as it began. */
  disabled: boolean;
  onSelect: (providerId: string, model: string, effort?: AssistantEffort | null) => void;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, bottom: 0, maxHeight: 320 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuDismiss(open, [menuRef, buttonRef], () => setOpen(false));

  const provider = settings.providers.find((p) => p.id === settings.activeProviderId) ?? null;
  const model = provider?.models.find((m) => m.id === settings.model) ?? null;
  const withModels = settings.providers.filter((p) => p.models.length > 0);
  const effortText = model?.effort ? EFFORT_LABEL[model.effort] : null;
  // The button's name ends with the text it shows (the effort without the word).
  const summaryShown = model ? [model.name, provider?.name, effortText].filter(Boolean).join(" · ") : "Choose a model";
  const summary = model ? [model.name, provider?.name, effortText && `${effortText} effort`].filter(Boolean).join(" · ") : null;

  const openMenu = () => {
    const r = buttonRef.current?.getBoundingClientRect();
    if (r) {
      const left = Math.max(4, Math.min(r.left, window.innerWidth - MENU_WIDTH - 4));
      // Above the button: it sits at the bottom of the panel.
      setPos({ left, bottom: Math.max(4, window.innerHeight - r.top + 2), maxHeight: Math.max(120, r.top - 8) });
    }
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Assistant model: ${summaryShown}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={disabled ? "The model stays until the answer is complete" : summary ? `Model: ${summary}` : "Choose the model"}
        onClick={() => (open ? close(false) : openMenu())}
        className="h-[22px] min-w-0 max-w-full flex items-center gap-1 pl-1.5 pr-1 rounded-xs text-[11px] cursor-pointer hover:bg-(--color-vsc-list-hover) disabled:cursor-default disabled:hover:bg-transparent"
        style={{ color: "var(--color-vsc-text)", background: open ? "var(--color-vsc-list-hover)" : undefined }}
      >
        <span className="truncate">{model ? model.name : "Choose a model"}</span>
        {model && (
          <span className="truncate shrink-[2]" style={{ color: "var(--color-vsc-text-muted)" }}>
            {`· ${[provider?.name, effortText].filter(Boolean).join(" · ")}`}
          </span>
        )}
        {/* Locked while an answer runs: the name keeps its contrast, the chevron fades. */}
        <ChevronDown
          size={12}
          strokeWidth={1.75}
          className="shrink-0"
          style={{ color: "var(--color-vsc-text-muted)", opacity: disabled ? 0.4 : undefined }}
          aria-hidden
        />
      </button>
      {open && (
        <Menu
          ref={menuRef}
          label="Assistant model"
          onClose={() => close(true)}
          initialFocus="first"
          minWidth={MENU_WIDTH}
          className={`fixed ${MENU_Z} overflow-y-auto`}
          style={{ left: pos.left, bottom: pos.bottom, maxWidth: 360, maxHeight: pos.maxHeight }}
        >
          {withModels.map((p, i) => (
            <Fragment key={p.id}>
              {i > 0 && <MenuSeparator />}
              <div role="group" aria-label={p.name}>
                <MenuHeading>{p.name}</MenuHeading>
                {p.models.map((m) => (
                  <MenuItem
                    key={m.id}
                    role="menuitemradio"
                    checked={p.id === provider?.id && m.id === model?.id}
                    title={m.name !== m.id ? m.id : undefined}
                    onClick={() => {
                      close(true);
                      onSelect(p.id, m.id);
                    }}
                  >
                    <span className="block truncate">{m.name}</span>
                  </MenuItem>
                ))}
              </div>
            </Fragment>
          ))}
          {model && model.efforts.length > 0 && provider && (
            <>
              <MenuSeparator />
              <div role="group" aria-label="Effort">
                <MenuHeading>Effort</MenuHeading>
                <MenuItem
                  role="menuitemradio"
                  checked={model.effort === null}
                  title="The model's own default level"
                  onClick={() => {
                    close(true);
                    onSelect(provider.id, model.id, null);
                  }}
                >
                  Default
                </MenuItem>
                {EFFORTS.filter((e) => model.efforts.includes(e)).map((e) => (
                  <MenuItem
                    key={e}
                    role="menuitemradio"
                    checked={model.effort === e}
                    onClick={() => {
                      close(true);
                      onSelect(provider.id, model.id, e);
                    }}
                  >
                    {EFFORT_LABEL[e]}
                  </MenuItem>
                ))}
              </div>
            </>
          )}
          {withModels.length > 0 && <MenuSeparator />}
          <MenuItem
            title="Providers, keys and the models in this list (File › Assistant settings)"
            onClick={() => {
              close(false);
              onManage();
            }}
          >
            Manage models
          </MenuItem>
        </Menu>
      )}
    </>
  );
}
