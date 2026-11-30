"use client";

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp, Search, Sparkles, X } from "lucide-react";
import { LENGTH_STEPS, MAX_LENGTH, snapLength, stepDown, stepUp } from "@/lib/length";
import { cx } from "../ui";
import { COLOR_HEX, statusColor } from "./query";

// Small editing pieces for the Database view: a popover, a pill, and pickers for selects
// and relations (search, pick one or several, clear).

export function Pill({ label, color = "gray", onRemove }: { label: string; color?: string; onRemove?: () => void }) {
  const hex = COLOR_HEX[color] ?? COLOR_HEX.gray;
  return (
    <span
      className="inline-flex max-w-[13rem] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium"
      style={{ background: `${hex}22`, color: hex, boxShadow: `inset 0 0 0 1px ${hex}44` }}
      title={label}
    >
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: hex }} />
      <span className="truncate">{label}</span>
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="-mr-0.5 rounded hover:bg-white/10"
        >
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

export const StatusPill = ({ status }: { status: string }) => <Pill label={status} color={statusColor(status)} />;

/** Anchored popover that closes on outside click or Escape. */
export function Popover({
  open,
  onClose,
  anchor,
  children,
  align = "left",
  width = "w-64",
}: {
  open: boolean;
  onClose: () => void;
  anchor: ReactNode;
  children: ReactNode;
  align?: "left" | "right";
  width?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxH: number } | null>(null);

  // The menu floats above everything (a portal with fixed position), so a table that scrolls
  // sideways can't clip it. It opens downward, or upward when there's more room above.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = ref.current?.getBoundingClientRect();
      if (!r) return;
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const w = menu.current?.offsetWidth ?? 256;
      const left = Math.max(8, Math.min(align === "right" ? r.right - w : r.left, window.innerWidth - w - 8));
      setPos(below >= 240 || below >= above
        ? { left, top: r.bottom + 4, maxH: Math.min(320, below) }
        : { left, bottom: window.innerHeight - r.top + 4, maxH: Math.min(320, above) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !menu.current?.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, onClose]);

  return (
    <div ref={ref} className="relative">
      {anchor}
      {open &&
        createPortal(
          <div
            ref={menu}
            style={pos ? { left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxH } : { visibility: "hidden" }}
            className={cx(
              "animate-pop fixed z-[60] overflow-y-auto rounded-xl bg-[#10131d]/95 p-1.5 shadow-2xl ring-1 ring-white/12 backdrop-blur-xl scroll-thin",
              width,
            )}
          >
            {children}
          </div>,
          document.body,
        )}
    </div>
  );
}

export type Option = { value: string; label: string; color?: string; hint?: string; depth?: number; disabled?: boolean; /** A heading shown above the first option of each section. */ section?: string };

/** Pick one or several options, with search. `multi` keeps the menu open while picking. */
export function OptionPicker({
  options,
  selected,
  onChange,
  multi = false,
  allowEmpty = true,
  placeholder = "Search…",
  onCreate,
}: {
  options: Option[];
  selected: string[];
  onChange: (values: string[]) => void;
  multi?: boolean;
  allowEmpty?: boolean;
  placeholder?: string;
  /** Offer "Create …" for a search with no exact match. */
  onCreate?: (label: string) => void;
}) {
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? options.filter((o) => o.label.toLowerCase().includes(s)) : options;
  }, [q, options]);
  const toggle = (v: string) => {
    if (multi) onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);
    else onChange(selected[0] === v && allowEmpty ? [] : [v]);
  };
  const exact = options.some((o) => o.label.toLowerCase() === q.trim().toLowerCase());
  return (
    <div>
      {options.length > 6 && (
        <label className="mb-1 flex items-center gap-2 rounded-lg bg-white/6 px-2 py-1.5">
          <Search className="size-3.5 text-ink-3" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={placeholder}
            className="w-full bg-transparent text-[13px] outline-none placeholder:text-ink-3"
          />
        </label>
      )}
      {allowEmpty && selected.length > 0 && (
        <button type="button" onClick={() => onChange([])} className="w-full rounded-lg px-2 py-1.5 text-left text-[12.5px] text-ink-3 hover:bg-white/8">
          Clear
        </button>
      )}
      {list.map((o, i) => (
        <Fragment key={o.value}>
        {o.section && o.section !== list[i - 1]?.section && (
          <p className={cx("px-2 pb-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-ink-3", i > 0 ? "pt-2" : "pt-0.5")}>{o.section}</p>
        )}
        <button
          type="button"
          disabled={o.disabled}
          onClick={() => toggle(o.value)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
          style={o.depth ? { paddingLeft: 8 + o.depth * 14 } : undefined}
        >
          <span className="min-w-0 flex-1 truncate">
            {o.color ? <Pill label={o.label} color={o.color} /> : o.label}
            {o.hint && <span className="ml-1.5 text-[11px] text-ink-3">{o.hint}</span>}
          </span>
          {selected.includes(o.value) && <Check className="size-3.5 shrink-0 text-primary-hi" />}
        </button>
        </Fragment>
      ))}
      {!list.length && !onCreate && <p className="px-2 py-1.5 text-[12.5px] text-ink-3">Nothing matches.</p>}
      {onCreate && q.trim() && !exact && (
        <button
          type="button"
          onClick={() => {
            onCreate(q.trim());
            setQ("");
          }}
          className="w-full rounded-lg px-2 py-1.5 text-left text-[13px] text-primary-hi hover:bg-white/8"
        >
          Create “{q.trim()}”
        </button>
      )}
    </div>
  );
}

/** A table cell that opens a picker. */
export function PickerCell({
  display,
  options,
  selected,
  onChange,
  multi,
  label,
  onCreate,
  width,
  allowEmpty = true,
}: {
  allowEmpty?: boolean;
  display: ReactNode;
  options: Option[];
  selected: string[];
  onChange: (v: string[]) => void;
  multi?: boolean;
  label: string;
  onCreate?: (label: string) => void;
  width?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width={width}
      anchor={
        <button
          type="button"
          aria-label={label}
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-7 w-full flex-wrap items-center gap-1 rounded-md px-1.5 py-1 text-left hover:bg-white/6"
        >
          {display}
        </button>
      }
    >
      <OptionPicker
        options={options}
        selected={selected}
        multi={multi}
        allowEmpty={allowEmpty}
        onCreate={onCreate}
        onChange={(v) => {
          onChange(v);
          if (!multi) setOpen(false);
        }}
      />
    </Popover>
  );
}

/** Inline text that turns into an input on click; saves on Enter or blur. */
export function EditableText({
  value,
  onSave,
  className,
  placeholder = "Untitled",
  inputMode,
  label,
}: {
  value: string;
  onSave: (v: string) => void;
  className?: string;
  placeholder?: string;
  inputMode?: "text" | "numeric";
  label: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (!editing)
    return (
      <button
        type="button"
        aria-label={label}
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
        className={cx("min-h-7 w-full truncate rounded-md px-1.5 py-1 text-left hover:bg-white/6", !value && "text-ink-3", className)}
      >
        {value || placeholder}
      </button>
    );
  const commit = () => {
    setEditing(false);
    if (draft.trim() !== value) onSave(draft.trim());
  };
  return (
    <input
      autoFocus
      aria-label={label}
      inputMode={inputMode}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setEditing(false);
      }}
      className={cx("min-h-7 w-full rounded-md bg-white/10 px-1.5 py-1 outline-none ring-1 ring-primary/60", className)}
    />
  );
}

/** A date cell: native picker, with a clear button. */
export function DateCell({ value, onChange, label, overdue }: { value: string | null; onChange: (v: string | null) => void; label: string; overdue?: boolean }) {
  const day = value?.slice(0, 10) ?? "";
  return (
    <div className="group/date flex items-center gap-1">
      <input
        type="date"
        aria-label={label}
        value={day}
        onChange={(e) => onChange(e.target.value || null)}
        className={cx(
          "min-h-7 w-full rounded-md bg-transparent px-1.5 py-1 text-[12.5px] outline-none [color-scheme:dark] hover:bg-white/6 focus:bg-white/10",
          !day && "text-ink-3/60",
          overdue && "text-danger-hi",
        )}
      />
      {day && (
        <button type="button" aria-label={`Clear ${label}`} onClick={() => onChange(null)} className="hidden rounded p-0.5 text-ink-3 hover:bg-white/10 group-hover/date:block">
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

/**
 * A task's length: the time, with up/down buttons that move one step (5m … 4h). The buttons
 * show on hover, or when the cell is tapped on a phone; tap or click the time to type one.
 */
export function LengthCell({
  value,
  byAi = false,
  onChange,
  onTooLong,
  disabled = false,
}: {
  value: number | null;
  byAi?: boolean;
  onChange: (min: number | null) => void;
  onTooLong?: () => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const commit = () => {
    setEditing(false);
    const v = draft.trim().toLowerCase();
    if (!v) return onChange(null);
    const hm = v.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+)\s*m?)?$/);
    const m = hm ? Math.round(Number(hm[1]) * 60 + (hm[2] ? Number(hm[2]) : 0)) : v.match(/^\d+\s*m?$/) ? parseInt(v, 10) : NaN;
    if (!Number.isFinite(m) || m <= 0) return;
    if (m > MAX_LENGTH) onTooLong?.();
    onChange(snapLength(Math.min(m, MAX_LENGTH)));
  };
  if (editing)
    return (
      <input
        autoFocus
        aria-label="Length"
        value={draft}
        placeholder="45m, 1h 30m"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setEditing(false);
          if (e.key === "ArrowUp") { e.preventDefault(); onChange(stepUp(value)); setEditing(false); }
          if (e.key === "ArrowDown") { e.preventDefault(); onChange(stepDown(value)); setEditing(false); }
        }}
        className="min-h-7 w-full rounded-md bg-white/10 px-1.5 py-1 text-[12.5px] outline-none ring-1 ring-primary/50"
      />
    );
  const arrow = "grid h-3.5 w-4 place-items-center rounded text-ink-3 hover:bg-white/12 hover:text-ink disabled:opacity-30";
  return (
    <div tabIndex={-1} className="group/len flex min-h-7 items-center gap-0.5 rounded-md outline-none focus-within:bg-white/6 hover:bg-white/6">
      <button
        type="button"
        disabled={disabled}
        aria-label={`Length ${value ? fmtLen(value) : "not set"}, change it`}
        onClick={() => {
          setDraft(value ? fmtLen(value) : "");
          setEditing(true);
        }}
        className={cx("min-w-0 flex-1 truncate px-1.5 py-1 text-left text-[12.5px]", !value && "text-ink-3/60")}
        title={value ? (byAi ? "Estimated by AI" : undefined) : "No length yet: counts as 1h"}
      >
        {value ? fmtLen(value) : "1h?"}
      </button>
      {byAi && value !== null && <Sparkles className="size-3 shrink-0 text-known" aria-label="Estimated by AI" />}
      {!disabled && (
        <span className="flex flex-col opacity-0 transition-opacity focus-within:opacity-100 group-focus-within/len:opacity-100 group-hover/len:opacity-100">
          <button type="button" aria-label="Longer" className={arrow} disabled={value === MAX_LENGTH} onClick={() => onChange(stepUp(value))}>
            <ChevronUp className="size-3" />
          </button>
          <button type="button" aria-label="Shorter" className={arrow} disabled={value === LENGTH_STEPS[0]} onClick={() => onChange(stepDown(value))}>
            <ChevronDown className="size-3" />
          </button>
        </span>
      )}
    </div>
  );
}

const fmtLen = (m: number) => (m < 60 ? `${m}m` : m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`);
