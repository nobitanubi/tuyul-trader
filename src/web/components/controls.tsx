import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronRightIcon, CloseIcon, EyeIcon, MinusIcon, PlusIcon, SearchIcon, WarningIcon } from "./icons";

export interface CustomSelectOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
}

/** Dropdown custom tema Tuyul Trader (bukan select bawaan browser). */
export function CustomSelect<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
  compact = false,
  disabled = false,
}: {
  value: T;
  options: CustomSelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  compact?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const [activeIndex, setActiveIndex] = useState(selectedIndex);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId().replace(/:/g, "");
  const listId = `${baseId}-listbox`;

  useEffect(() => {
    if (!open) return;
    setActiveIndex(selectedIndex);
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
      return;
    }
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    const stepEnabled = (from: number, direction: 1 | -1) => {
      let next = from;
      do {
        next += direction;
      } while (next >= 0 && next < options.length && options[next]?.disabled);
      return next >= 0 && next < options.length ? next : from;
    };
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => stepEnabled(index, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => stepEnabled(index, -1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(stepEnabled(-1, 1));
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(stepEnabled(options.length, -1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(activeIndex);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className={`custom-select${compact ? " custom-select-compact" : ""}${open ? " is-open" : ""}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={buttonRef}
        type="button"
        className="custom-select-button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled}
        aria-activedescendant={open ? `${baseId}-option-${activeIndex}` : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <span>{options[selectedIndex]?.label ?? ""}</span>
        <ChevronRightIcon className="custom-select-chevron" />
      </button>
      {open && (
        <div ref={listRef} id={listId} className="custom-select-list" role="listbox" aria-label={ariaLabel}>
          {options.map((option, index) => (
            <button
              key={String(option.value)}
              id={`${baseId}-option-${index}`}
              data-option-index={index}
              type="button"
              role="option"
              aria-selected={option.value === value}
              aria-disabled={option.disabled || undefined}
              disabled={option.disabled}
              aria-label={option.disabled && option.disabledReason ? `${option.label}. ${option.disabledReason}` : option.label}
              tabIndex={-1}
              className={`custom-select-option${index === activeIndex ? " is-active" : ""}${option.value === value ? " is-selected" : ""}${option.disabled ? " is-disabled" : ""}`}
              onMouseEnter={() => { if (!option.disabled) setActiveIndex(index); }}
              onClick={() => choose(index)}
            >
              <span>{option.label}</span>
              {option.value === value && <CheckIcon />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Checkbox custom dengan semantik checkbox yang tetap aksesibel. */
export function CustomCheckbox({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`custom-checkbox${checked ? " is-checked" : ""}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onChange(!checked);
      }}
    >
      {checked && <CheckIcon />}
    </button>
  );
}

/** Dialog konfirmasi custom, pengganti window.confirm bawaan browser. */
export function ConfirmDialog({
  open,
  heading,
  message,
  confirmLabel,
  cancelLabel = "Batal",
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  heading: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const headingId = useId().replace(/:/g, "");

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;
  return createPortal(
    <div
      className="asset-modal-backdrop live-modal-backdrop custom-confirm-backdrop"
      role="presentation"
      onClick={() => { if (!busy) onCancel(); }}
    >
      <div
        className="asset-modal live-modal custom-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={headingId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="section-head">
          <h2 id={headingId} className="card-title">{heading}</h2>
          <button type="button" className="icon-btn" aria-label="Batal" disabled={busy} onClick={onCancel}>
            <CloseIcon />
          </button>
        </div>
        <div className="custom-confirm-message"><WarningIcon className="inline-icon" /> {message}</div>
        <div className="live-modal-actions custom-confirm-actions">
          <button ref={cancelRef} type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn ${danger ? "btn-danger" : "btn-primary"}`}
            disabled={busy}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Input angka custom: tanpa spinner bawaan, stepper tema sendiri. */
export function NumberField({
  value,
  onChange,
  min,
  max,
  step = 0.1,
  ariaLabel,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  min: number;
  max: number;
  step?: number;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const adjust = (direction: 1 | -1) => {
    const current = Number(value.replace(",", "."));
    const base = Number.isFinite(current) ? current : min;
    const next = Math.min(max, Math.max(min, base + direction * step));
    onChange(String(Number(next.toFixed(2))));
  };
  return (
    <span className="custom-number-field">
      <input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value.replace(/[^0-9.,]/g, ""))}
      />
      <span className="custom-number-steppers">
        <button type="button" disabled={disabled} aria-label={`Tambah ${ariaLabel}`} onClick={() => adjust(1)}><PlusIcon /></button>
        <button type="button" disabled={disabled} aria-label={`Kurangi ${ariaLabel}`} onClick={() => adjust(-1)}><MinusIcon /></button>
      </span>
    </span>
  );
}

/** Pencarian custom: tombol hapus sendiri, bukan tombol native search. */
export function SearchField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  autoFocus = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  autoFocus?: boolean;
}) {
  return (
    <span className="custom-search-field">
      <SearchIcon className="custom-search-icon" />
      <input
        type="text"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button type="button" aria-label={`Hapus ${ariaLabel.toLowerCase()}`} onClick={() => onChange("")}>
          <CloseIcon />
        </button>
      )}
    </span>
  );
}

/** Kata sandi/secret custom dengan tombol lihat sendiri. */
export function PasswordField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  autoComplete = "off",
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  autoComplete?: string;
  disabled?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <span className="custom-password-field">
      <input
        type={visible ? "text" : "password"}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        aria-label={visible ? `Sembunyikan ${ariaLabel.toLowerCase()}` : `Tampilkan ${ariaLabel.toLowerCase()}`}
        aria-pressed={visible}
        disabled={disabled}
        onClick={() => setVisible((current) => !current)}
      >
        <EyeIcon />
      </button>
    </span>
  );
}
