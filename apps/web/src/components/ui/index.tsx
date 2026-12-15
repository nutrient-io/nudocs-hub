// Apache-2.0 UI primitives built directly on react-aria-components.
// Drop-in replacement for @baseline-ui/core with zero proprietary runtime dependencies.

import {
  Children,
  type ComponentType,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Dialog as AriaDialog,
  Modal as AriaModal,
  Popover as AriaPopover,
  Select as AriaSelect,
  Switch as AriaSwitch,
  Tabs as AriaTabs,
  Button,
  DialogTrigger,
  Heading,
  I18nProvider,
  Input,
  type Key,
  Label,
  ListBox,
  ListBoxItem,
  ModalOverlay,
  SearchField,
  SelectValue,
  Tab,
  TabList,
  TabPanel,
  Text,
  TextArea,
  TextField,
} from "react-aria-components";
import { CaretDownIcon, type UiIconProps, XIcon } from "./icons";
import styles from "./ui.module.css";

export { AvatarIcon, CaretDownIcon, EditIcon, LockIcon, XIcon } from "./icons";
export { I18nProvider };

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

// ---- Theme / User Preferences ----

export function useUserPreferences(): { colorScheme: "light" | "dark" } {
  const [scheme, setScheme] = useState<"light" | "dark">(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light",
  );
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = () => setScheme(mq.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return { colorScheme: scheme };
}

// ---- Buttons ----

export type ButtonVariant = "primary" | "secondary" | "tertiary" | "ghost" | "error" | "error-secondary";

function variantClass(variant: ButtonVariant): string | undefined {
  switch (variant) {
    case "primary":
      return styles.btnPrimary;
    case "secondary":
      return styles.btnSecondary;
    case "tertiary":
      return styles.btnTertiary;
    case "ghost":
      return styles.btnGhost;
    case "error":
      return styles.btnError;
    case "error-secondary":
      return styles.btnErrorSecondary;
  }
}

export interface ActionButtonProps {
  label: ReactNode;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  type?: "button" | "submit" | "reset";
  onPress?: () => void;
  isDisabled?: boolean;
  iconStart?: ComponentType<UiIconProps>;
  iconEnd?: ComponentType<UiIconProps>;
  className?: string;
  "aria-label"?: string;
  "aria-pressed"?: boolean;
  "data-testid"?: string;
  title?: string;
}

export function ActionButton({
  label,
  variant = "secondary",
  size = "md",
  type = "button",
  onPress,
  isDisabled,
  iconStart: IconStart,
  iconEnd: IconEnd,
  className,
  ...rest
}: ActionButtonProps) {
  return (
    <Button
      type={type}
      onPress={onPress}
      isDisabled={isDisabled}
      className={cx(styles.btn, variantClass(variant), size === "sm" && styles.btnSm, className)}
      {...rest}
    >
      {IconStart ? <IconStart size={size === "sm" ? 13 : 15} /> : null}
      <span>{label}</span>
      {IconEnd ? <IconEnd size={size === "sm" ? 12 : 13} /> : null}
    </Button>
  );
}

export interface ActionIconButtonProps {
  icon: ComponentType<UiIconProps>;
  "aria-label": string;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  onPress?: () => void;
  isDisabled?: boolean;
  className?: string;
  "data-testid"?: string;
  title?: string;
}

export function ActionIconButton({
  icon: Icon,
  variant = "tertiary",
  size = "md",
  onPress,
  isDisabled,
  className,
  ...rest
}: ActionIconButtonProps) {
  return (
    <Button
      type="button"
      onPress={onPress}
      isDisabled={isDisabled}
      className={cx(
        styles.btn,
        styles.btnIcon,
        variantClass(variant),
        size === "sm" && styles.btnSm,
        className,
      )}
      {...rest}
    >
      <Icon size={size === "sm" ? 15 : 17} />
    </Button>
  );
}

// ---- InlineAlert ----

export interface InlineAlertProps {
  variant?: "info" | "success" | "warning" | "error";
  arrangement?: "single" | "multi";
  title?: ReactNode;
  description?: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  onClose?: () => void;
  className?: string;
  "data-testid"?: string;
}

export function InlineAlert({
  variant = "info",
  title,
  description,
  actionLabel,
  onAction,
  onClose,
  className,
  "data-testid": testId,
}: InlineAlertProps) {
  const vc =
    variant === "error"
      ? styles.alertError
      : variant === "warning"
        ? styles.alertWarning
        : variant === "success"
          ? styles.alertSuccess
          : styles.alertInfo;
  return (
    <div role="alert" className={cx(styles.alert, vc, className)} data-testid={testId}>
      <div className={styles.alertBody}>
        {title ? <div className={styles.alertTitle}>{title}</div> : null}
        {description ? <div className={styles.alertDescription}>{description}</div> : null}
      </div>
      {actionLabel || onClose ? (
        <div className={styles.alertActions}>
          {actionLabel && onAction ? (
            <ActionButton label={actionLabel} variant="secondary" size="sm" onPress={onAction} />
          ) : null}
          {onClose ? (
            <ActionIconButton icon={XIcon} aria-label="Dismiss" variant="ghost" size="sm" onPress={onClose} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ---- Tag ----

export interface TagProps {
  children: ReactNode;
  variant?: "neutral" | "green" | "red" | "yellow" | "orange" | "blue";
  size?: "sm" | "md";
  className?: string;
  "data-testid"?: string;
}

export function Tag({ children, variant = "neutral", className, "data-testid": testId }: TagProps) {
  const vc =
    variant === "green"
      ? styles.tagGreen
      : variant === "red"
        ? styles.tagRed
        : variant === "yellow"
          ? styles.tagYellow
          : variant === "orange"
            ? styles.tagOrange
            : variant === "blue"
              ? styles.tagBlue
              : "";
  return (
    <span className={cx(styles.tag, vc, className)} data-testid={testId}>
      {children}
    </span>
  );
}

// ---- ProgressSpinner ----

export function ProgressSpinner({
  size = "md",
  "aria-label": ariaLabel = "Loading",
  className,
}: {
  size?: "sm" | "md" | "lg";
  "aria-label"?: string;
  className?: string;
}) {
  const sc = size === "sm" ? styles.spinnerSm : size === "lg" ? styles.spinnerLg : styles.spinnerMd;
  return <span role="progressbar" aria-label={ariaLabel} className={cx(styles.spinner, sc, className)} />;
}

// ---- TextInput & SearchInput ----

export interface TextInputProps {
  label?: string;
  "aria-label"?: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  name?: string;
  autoComplete?: string;
  autoFocus?: boolean;
  placeholder?: string;
  description?: string;
  errorMessage?: string;
  isDisabled?: boolean;
  isMultiLine?: boolean;
  rows?: number;
  validationState?: "error" | "valid";
  className?: string;
  "data-testid"?: string;
  onFocus?: () => void;
  onBlur?: () => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
}

export function TextInput({
  label,
  "aria-label": ariaLabel,
  value,
  onChange,
  type = "text",
  name,
  autoComplete,
  autoFocus,
  placeholder,
  description,
  errorMessage,
  isDisabled,
  isMultiLine,
  rows = 3,
  validationState,
  className,
  "data-testid": testId,
  onFocus,
  onBlur,
  onKeyDown,
}: TextInputProps) {
  const isError = validationState === "error" || Boolean(errorMessage);
  return (
    <TextField
      value={value}
      onChange={onChange}
      isDisabled={isDisabled}
      isInvalid={isError}
      validationBehavior="aria"
      aria-label={label ? undefined : ariaLabel}
      className={cx(styles.field, className)}
    >
      {label ? <Label className={styles.fieldLabel}>{label}</Label> : null}
      {isMultiLine ? (
        <TextArea
          rows={rows}
          name={name}
          autoFocus={autoFocus}
          placeholder={placeholder}
          data-testid={testId}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
          className={cx(styles.textarea, isError && styles.inputError)}
        />
      ) : (
        <Input
          type={type}
          name={name}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          placeholder={placeholder}
          data-testid={testId}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
          className={cx(styles.input, isError && styles.inputError)}
        />
      )}
      {errorMessage ? (
        <Text slot="errorMessage" role="alert" className={styles.fieldDescription}>
          {errorMessage}
        </Text>
      ) : description ? (
        <Text slot="description" className={styles.fieldDescription}>
          {description}
        </Text>
      ) : null}
    </TextField>
  );
}

export interface SearchInputProps {
  "aria-label"?: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  "data-testid"?: string;
}

export function SearchInput({
  "aria-label": ariaLabel = "Search",
  placeholder,
  value,
  onChange,
  className,
  "data-testid": testId,
}: SearchInputProps) {
  return (
    <SearchField
      value={value}
      onChange={onChange}
      aria-label={ariaLabel}
      className={cx(styles.searchWrap, className)}
    >
      <Input placeholder={placeholder} data-testid={testId} className={styles.input} />
      {value ? (
        <Button
          type="button"
          aria-label="Clear search"
          className={styles.searchClear}
          onPress={() => onChange("")}
        >
          <XIcon size={13} />
        </Button>
      ) : null}
    </SearchField>
  );
}

// ---- Select ----

export interface SelectItemOption {
  id: string;
  label: string;
}

export interface SelectProps {
  label?: string;
  "aria-label"?: string;
  items: readonly SelectItemOption[];
  selectedKey: string;
  onSelectionChange: (key: Key | null) => void;
  isDisabled?: boolean;
  className?: string;
  triggerClassName?: string;
  "data-testid"?: string;
}

export function Select({
  label,
  "aria-label": ariaLabel,
  items,
  selectedKey,
  onSelectionChange,
  isDisabled,
  className,
  triggerClassName,
  "data-testid": testId,
}: SelectProps) {
  return (
    <AriaSelect
      selectedKey={selectedKey}
      onSelectionChange={onSelectionChange}
      isDisabled={isDisabled}
      aria-label={label ? undefined : ariaLabel}
      className={cx(styles.field, className)}
    >
      {label ? <Label className={styles.fieldLabel}>{label}</Label> : null}
      <Button className={cx(styles.selectTrigger, triggerClassName)} data-testid={testId}>
        <SelectValue />
        <CaretDownIcon size={12} />
      </Button>
      <AriaPopover className={styles.selectPopover} offset={4}>
        <ListBox className={styles.selectList}>
          {items.map((item) => (
            <ListBoxItem key={item.id} id={item.id} textValue={item.label} className={styles.selectOption}>
              {item.label}
            </ListBoxItem>
          ))}
        </ListBox>
      </AriaPopover>
    </AriaSelect>
  );
}

// ---- Switch ----

export interface SwitchProps {
  label?: ReactNode;
  labelPosition?: "left" | "right";
  isSelected: boolean;
  onChange: (selected: boolean) => void;
  isDisabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "data-testid"?: string;
}

export function Switch({
  label,
  labelPosition = "right",
  isSelected,
  onChange,
  isDisabled,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "data-testid": testId,
}: SwitchProps) {
  return (
    <AriaSwitch
      isSelected={isSelected}
      onChange={onChange}
      isDisabled={isDisabled}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cx(styles.switch, className)}
      data-testid={testId}
    >
      {label !== undefined && labelPosition === "left" ? <span>{label}</span> : null}
      <span className={styles.switchTrack} aria-hidden="true">
        <span className={styles.switchThumb} />
      </span>
      {label !== undefined && labelPosition === "right" ? <span>{label}</span> : null}
    </AriaSwitch>
  );
}

// ---- Tabs & TabItem ----

export interface TabItemProps {
  value: string;
  title: ReactNode;
  children: ReactNode;
}

export function TabItem({ children }: TabItemProps) {
  return <>{children}</>;
}

export interface TabsProps {
  "aria-label"?: string;
  variant?: "ghost" | "default";
  selectedValue: string;
  onSelectionChange: (key: Key) => void;
  children: ReactNode;
  className?: string;
  tabHeaderClassName?: string;
}

export function Tabs({
  "aria-label": ariaLabel,
  selectedValue,
  onSelectionChange,
  children,
  className,
  tabHeaderClassName,
}: TabsProps) {
  const items: ReactElement<TabItemProps>[] = [];
  Children.forEach(children, (child) => {
    if (isValidElement<TabItemProps>(child)) items.push(child);
  });
  return (
    <AriaTabs
      selectedKey={selectedValue}
      onSelectionChange={onSelectionChange}
      className={cx(styles.tabs, className)}
    >
      <TabList aria-label={ariaLabel} className={cx(styles.tabList, tabHeaderClassName)}>
        {items.map((item) => (
          <Tab key={item.props.value} id={item.props.value} className={styles.tab}>
            {item.props.title}
          </Tab>
        ))}
      </TabList>
      {items.map((item) => (
        <TabPanel key={item.props.value} id={item.props.value} className={styles.tabPanel}>
          {item.props.children}
        </TabPanel>
      ))}
    </AriaTabs>
  );
}

// ---- Modal, Dialog, Popover ----

export function Modal({
  isOpen,
  onOpenChange,
  isDismissable = true,
  isKeyboardDismissDisabled = false,
  children,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  isDismissable?: boolean;
  isKeyboardDismissDisabled?: boolean;
  children: ReactNode;
}) {
  if (!isOpen) return null;
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={isKeyboardDismissDisabled}
      className={styles.modalOverlay}
    >
      {children}
    </ModalOverlay>
  );
}

export function ModalContent({
  isDismissable = true,
  isKeyboardDismissDisabled = false,
  children,
}: {
  isDismissable?: boolean;
  isKeyboardDismissDisabled?: boolean;
  children: (() => ReactNode) | ReactNode;
}) {
  return (
    <AriaModal
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={isKeyboardDismissDisabled}
      className={styles.modal}
    >
      {typeof children === "function" ? children() : children}
    </AriaModal>
  );
}

export function Dialog({
  size = "md",
  className,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: {
  size?: "sm" | "md" | "lg" | "content";
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  children: ReactNode;
}) {
  const sc =
    size === "sm"
      ? styles.dialogSm
      : size === "lg"
        ? styles.dialogLg
        : size === "content"
          ? styles.dialogContent
          : styles.dialogMd;
  return (
    <AriaDialog aria-label={ariaLabel} data-testid={testId} className={cx(styles.dialog, sc, className)}>
      {children}
    </AriaDialog>
  );
}

export function DialogTitle({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Heading slot="title" className={cx(styles.dialogTitle, className)}>
      {children}
    </Heading>
  );
}

export function Popover({ children }: { type?: "dialog"; children: ReactNode }) {
  return <DialogTrigger>{children}</DialogTrigger>;
}

export function PopoverTrigger({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function PopoverContent({
  placement = "bottom end",
  offset = 8,
  containerPadding = 12,
  children,
}: {
  placement?: "bottom start" | "bottom end" | "top start" | "top end" | "bottom" | "top";
  offset?: number;
  containerPadding?: number;
  children: ReactNode;
}) {
  return (
    <AriaPopover
      placement={placement}
      offset={offset}
      containerPadding={containerPadding}
      className={styles.popover}
    >
      {children}
    </AriaPopover>
  );
}

// ---- Lightweight Toast Queue ----

interface QueuedToast<T> {
  key: string;
  content: T;
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number | null;
  startedAt: number;
  hoverPaused: boolean;
  focusPaused: boolean;
}

type ToastPauseReason = "hover" | "focus";

function isToastPaused<T>(toast: QueuedToast<T>): boolean {
  return toast.hoverPaused || toast.focusPaused;
}

export class ToastQueue<T> {
  #items: QueuedToast<T>[] = [];
  #listeners = new Set<() => void>();
  #seq = 0;
  readonly #maxVisible: number;

  constructor(opts: { maxVisibleToasts?: number } = {}) {
    this.#maxVisible = opts.maxVisibleToasts ?? 3;
  }

  add(content: T, opts: { timeout?: number } = {}): string {
    const key = `toast_${++this.#seq}`;
    const timeout = opts.timeout ?? null;
    const timer = timeout ? setTimeout(() => this.close(key), timeout) : null;
    const next: QueuedToast<T> = {
      key,
      content,
      timer,
      remainingMs: timeout,
      startedAt: Date.now(),
      hoverPaused: false,
      focusPaused: false,
    };
    const combined = [...this.#items, next];
    // Preserve any paused/focused toast when trimming overflow.
    while (combined.length > this.#maxVisible) {
      const evictIdx = combined.findIndex((t) => !isToastPaused(t) && t.key !== key);
      if (evictIdx === -1) break;
      const [evicted] = combined.splice(evictIdx, 1);
      if (evicted?.timer) clearTimeout(evicted.timer);
    }
    this.#items = combined;
    this.#emit();
    return key;
  }

  pause(key: string, reason: ToastPauseReason = "hover"): void {
    const target = this.#items.find((t) => t.key === key);
    if (!target) return;
    const wasPaused = isToastPaused(target);
    if (reason === "hover") target.hoverPaused = true;
    else target.focusPaused = true;
    if (wasPaused) return;
    if (target.timer) {
      clearTimeout(target.timer);
      target.timer = null;
    }
    if (target.remainingMs !== null) {
      const elapsed = Date.now() - target.startedAt;
      target.remainingMs = Math.max(500, target.remainingMs - elapsed);
    }
  }

  resume(key: string, reason: ToastPauseReason = "hover"): void {
    const target = this.#items.find((t) => t.key === key);
    if (!target) return;
    const wasPaused = isToastPaused(target);
    if (reason === "hover") target.hoverPaused = false;
    else target.focusPaused = false;
    if (!wasPaused || isToastPaused(target)) return;
    if (target.remainingMs !== null) {
      target.startedAt = Date.now();
      target.timer = setTimeout(() => this.close(key), target.remainingMs);
    }
  }

  close(key: string): void {
    const target = this.#items.find((t) => t.key === key);
    if (!target) return;
    if (target.timer) clearTimeout(target.timer);
    this.#items = this.#items.filter((t) => t.key !== key);
    this.#emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): readonly QueuedToast<T>[] => this.#items;

  #emit(): void {
    for (const l of this.#listeners) l();
  }
}

export function GlobalToastRegion<T extends Omit<InlineAlertProps, "onClose"> & { canClose?: boolean }>({
  toastQueue,
}: {
  toastQueue: ToastQueue<T>;
}) {
  const id = useId();
  const toasts = useSyncExternalStore(toastQueue.subscribe, toastQueue.getSnapshot, toastQueue.getSnapshot);
  return (
    <section id={id} className={styles.toastRegion} aria-live="polite" aria-label="Notifications">
      {toasts.map((t) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: pauses auto-dismiss timer while user hovers or focuses toast controls
        <div
          key={t.key}
          className={styles.toastItem}
          onMouseEnter={() => toastQueue.pause(t.key, "hover")}
          onMouseLeave={() => toastQueue.resume(t.key, "hover")}
          onFocus={() => toastQueue.pause(t.key, "focus")}
          onBlur={() => toastQueue.resume(t.key, "focus")}
        >
          <InlineAlert
            variant={t.content.variant}
            title={t.content.title}
            description={t.content.description}
            onClose={t.content.canClose !== false ? () => toastQueue.close(t.key) : undefined}
          />
        </div>
      ))}
    </section>
  );
}
