import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps } from "react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";
const variants: Record<ButtonVariant, string> = {
  primary: "bg-fg text-bg border-fg hover:bg-accent hover:border-accent",
  secondary: "border-line bg-raised text-fg hover:border-line-strong",
  ghost: "border-transparent text-muted hover:text-fg",
  danger: "border-danger text-danger hover:bg-danger hover:text-bg",
};
const sizes: Record<ButtonSize, string> = { sm: "min-h-9 px-4 text-sm", md: "min-h-11 px-5 text-base", lg: "min-h-12 px-6 text-base" };
export const buttonClass = (variant: ButtonVariant = "primary", size: ButtonSize = "md", className?: string) =>
  cn(
    "inline-flex items-center justify-center rounded-full border font-bold whitespace-nowrap transition-colors duration-100 active:translate-y-px",
    "disabled:border-line disabled:bg-transparent disabled:text-muted aria-disabled:pointer-events-none aria-disabled:border-line aria-disabled:text-muted",
    variants[variant], sizes[size], className,
  );

type Look = { variant?: ButtonVariant; size?: ButtonSize };
export function Button({ variant, size, className, busy, children, disabled, type = "button", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & Look & { busy?: boolean }) {
  return (
    <button type={type} disabled={disabled || busy} aria-busy={busy || undefined} className={buttonClass(variant, size, className)} {...rest}>
      {busy && <span aria-hidden className="mr-3 inline-block size-2 animate-block rounded-full bg-current" />}
      {children}
    </button>
  );
}
export function LinkButton({ variant, size, className, ...rest }: ComponentProps<typeof Link> & Look) {
  return <Link className={buttonClass(variant, size, className)} {...rest} />;
}
