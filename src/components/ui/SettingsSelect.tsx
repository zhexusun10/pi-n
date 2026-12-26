import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useIsPresent } from "motion/react";
import { Check, ChevronDown } from "lucide-react";
import { getDesktopTitlebarInset } from "../../services/desktopPlatform";

interface Option<T extends string> {
  value: T;
  label: string;
  description?: string;
  /** Compact secondary text for the closed trigger; the list retains the full description. */
  valueDetail?: string;
  disabled?: boolean;
}

interface SettingsSelectProps<T extends string> {
  id?: string;
  menuClassName?: string;
  label: string;
  value: T;
  options: readonly Option<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
}

export function SettingsSelect<T extends string>({ id, menuClassName, label, value, options, disabled, onChange }: SettingsSelectProps<T>) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const present = useIsPresent();
  const [active, setActive] = useState<T | null>(null);
  const search = useRef({ text: "", time: 0 });
  const pointerMove = useRef(false);
  const selected = options.find(option => option.value === value);
  const selectedText = selected?.description ? `${selected.label} (${selected.description})` : selected?.label;
  const enabled = options.filter(option => !option.disabled);
  const initial = selected && !selected.disabled ? selected : enabled[0];
  const highlighted = enabled.find(option => option.value === active) ?? initial;
  const open = active !== null && !disabled && present && !!highlighted;
  const activeIndex = options.indexOf(highlighted);

  // Keep focus inside the dialog, but let the menu escape its clipped, scrolling cards.
  useLayoutEffect(() => {
    const button = trigger.current, menu = list.current;
    if (!open || !button || !menu) return;
    const rect = button.getBoundingClientRect();
    const above = rect.top - getDesktopTitlebarInset() - 16;
    const below = window.innerHeight - rect.bottom - 16;
    menu.style.minWidth = `${Math.min(window.innerWidth - 20, Math.max(148, rect.width))}px`;
    menu.style.maxHeight = "";
    const up = below < menu.offsetHeight && above > below;
    const space = up ? above : below;
    if (space < menu.offsetHeight) menu.style.maxHeight = `${Math.max(0, space)}px`;
    menu.style.left = `${Math.max(10, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 10))}px`;
    menu.style.top = `${up ? rect.top - menu.offsetHeight - 6 : rect.bottom + 6}px`;

    const close = () => setActive(null);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !button.contains(event.target)) close();
    };
    const onScroll = (event: Event) => {
      // A scroll that brought the trigger into view can dispatch after the click.
      if (!(event.target instanceof Node) || !event.target.contains(button)) return;
      const next = button.getBoundingClientRect();
      if (next.top !== rect.top || next.left !== rect.left) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      search.current.text = "";
    };
  }, [open, options.length]);

  useLayoutEffect(() => {
    // Hovering a partially visible row shouldn't scroll it out from under the pointer.
    if (open && !pointerMove.current) list.current?.children[activeIndex]?.scrollIntoView({ block: "nearest" });
    pointerMove.current = false;
  }, [open, activeIndex]);

  const choose = (option: Option<T>) => {
    if (option.disabled) return;
    setActive(null);
    if (option.value !== value) onChange(option.value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !initial) return;
    const index = enabled.indexOf(highlighted);
    switch (event.key) {
      case "Escape":
        if (!open) return;
        setActive(null);
        break;
      case "ArrowDown": case "ArrowUp": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive(open ? enabled[(index + step + enabled.length) % enabled.length].value : initial.value);
        break;
      }
      case "Home": case "End":
        setActive(enabled[event.key === "Home" ? 0 : enabled.length - 1].value);
        break;
      case "Enter": case " ":
        if (!open) return; // Let the button open via its native click.
        choose(highlighted);
        break;
      default: {
        if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        const key = event.key.toLowerCase();
        const prior = event.timeStamp - search.current.time < 600 ? search.current.text : "";
        const text = prior === key ? key : prior + key;
        search.current = { text, time: event.timeStamp };
        const start = text.length === 1 ? index + 1 : index;
        for (let i = 0; i < enabled.length; i++) {
          const option = enabled[(start + i) % enabled.length];
          if (option.label.toLowerCase().startsWith(text) || option.description?.toLowerCase().startsWith(text)) {
            setActive(option.value);
            break;
          }
        }
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return <>
    <button ref={trigger} type="button" id={id} className="settings-select" role="combobox" value={value}
      disabled={disabled || !initial} aria-label={label}
      aria-describedby={selected?.valueDetail ? undefined : `${listId}-value`}
      aria-description={selected?.valueDetail ? selectedText : undefined}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
      onKeyDown={onKeyDown} onBlur={() => setActive(null)}
      onMouseDown={event => {
        // WebKit can blur the trigger before click, closing the menu only to reopen it.
        if (open && event.button === 0) event.preventDefault();
      }}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setActive(open ? null : initial.value);
      }}>
      <span id={`${listId}-value`}>{selected?.valueDetail ? selected.label : selectedText}</span>
      {selected?.valueDetail && <small>{selected.valueDetail}</small>}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={list} id={listId} className={`settings-select-menu${menuClassName ? ` ${menuClassName}` : ""}`} role="listbox"
      aria-label={label} onMouseDown={event => event.preventDefault()}>
      {options.map((option, index) => (
        <div key={option.value} id={`${listId}-${index}`} role="option" data-value={option.value}
          aria-selected={option.value === value} aria-disabled={option.disabled} data-active={index === activeIndex}
          onPointerMove={event => {
            if (option.disabled || index === activeIndex || event.pointerType !== "mouse") return;
            pointerMove.current = true;
            setActive(option.value);
          }}
          onClick={() => choose(option)}>
          <span>{option.label}{option.description && <small>{option.description}</small>}</span>
          {option.value === value && <Check size={15} aria-hidden="true" />}
        </div>
      ))}
    </div>, document.body)}
  </>;
}
