import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useIsPresent } from "motion/react";
import { Check, ChevronDown, MessagesSquare, MessageSquarePlus, Reply, Sparkles, SquareTerminal, Workflow } from "lucide-react";
import { t } from "../../i18n";
import { getDesktopTitlebarInset } from "../../services/desktopPlatform";
import { useCompileModeHidden } from "../../services/displayPreferences";

const icons = { auto: Sparkles, current: Reply, existing: MessagesSquare, direct: MessageSquarePlus, compile: Workflow, local: SquareTerminal };
export type HookTarget = keyof typeof icons;

interface Props {
  value: HookTarget;
  labels: Record<HookTarget, string>;
  current: boolean;
  existing: boolean;
  onChange: (value: HookTarget) => void;
}

export function HookTargetMenu({ value, labels, current, existing, onChange }: Props) {
  const hideCompile = useCompileModeHidden();
  const options = (Object.keys(icons) as HookTarget[]).filter(key =>
    (key !== "current" || current) && (key !== "existing" || existing) && (key !== "compile" || !hideCompile));
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [active, setActive] = useState<HookTarget | null>(null);
  const present = useIsPresent();
  const open = present && active !== null;
  const Icon = icons[value];
  const label = t("触发后");

  // Keep DOM focus on the trigger inside the dialog. Only the floating list
  // escapes the dialog's scroll container, so it can't be clipped by the footer.
  useLayoutEffect(() => {
    const button = trigger.current, menu = list.current;
    if (!open || !button || !menu) return;
    const rect = button.getBoundingClientRect();
    const above = rect.top - getDesktopTitlebarInset() - 16;
    const below = window.innerHeight - rect.bottom - 16;
    const up = below < menu.offsetHeight && above > below;
    menu.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    // Cover the footer button's edge even at fractional display scales.
    const right = Math.max(10, window.innerWidth - rect.right - 1);
    menu.style.right = `${Math.min(window.innerWidth - menu.offsetWidth - 10, right)}px`;
    menu.style.top = `${up ? rect.top - menu.offsetHeight - 6 : rect.bottom + 6}px`;

    const close = () => setActive(null);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !button.contains(event.target)) close();
    };
    const dialog = button.closest('[role="dialog"]');
    document.addEventListener("pointerdown", outside, true);
    dialog?.addEventListener("scroll", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      dialog?.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (active) list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (key: HookTarget) => {
    setActive(null);
    onChange(key);
  };
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    switch (event.key) {
      case "Escape":
        if (!open) return;
        setActive(null);
        break;
      case "ArrowUp":
      case "ArrowDown": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive(active ? options[(options.indexOf(active) + step + options.length) % options.length] : value);
        break;
      }
      case "Home": case "End":
        setActive(options[event.key === "Home" ? 0 : options.length - 1]);
        break;
      case "Enter": case " ":
        if (!active) return;
        choose(active);
        break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return <div className="ambient-hook-routing">
    <label htmlFor={id}>{label}</label>
    <button type="button" ref={trigger} id={id} className="ambient-hook-select" role="combobox"
      aria-label={label} aria-describedby={`${id}-value`} aria-expanded={open} aria-haspopup="listbox"
      aria-controls={open ? `${id}-list` : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onKeyDown={keyDown} onBlur={() => setActive(null)} onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setActive(open ? null : value);
      }}>
      <Icon size={15} aria-hidden="true" /><span id={`${id}-value`}>{labels[value]}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={list} id={`${id}-list`} className="ambient-hook-menu" role="listbox"
      aria-label={label} onMouseDown={event => event.preventDefault()}>
      {options.map(key => {
        const OptionIcon = icons[key];
        return <div key={key} id={`${id}-${key}`} role="option" aria-selected={value === key}
          data-active={key === active} data-group-start={key === "direct" || key === "local"}
          onPointerMove={event => { if (event.pointerType === "mouse") setActive(key); }} onClick={() => choose(key)}>
          <OptionIcon size={15} aria-hidden="true" /><span>{labels[key]}</span>
          {value === key && <Check size={15} aria-hidden="true" />}
        </div>;
      })}
    </div>, document.body)}
  </div>;
}
