import { forwardRef, type ButtonHTMLAttributes } from "react";
import type { VariantProps } from "tailwind-variants";
import { button } from "./styles.ts";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>;

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(({ className, intent, size, type = "button", ...props }, ref) => {
  return <button ref={ref} type={type} className={button({ intent, size, class: className })} {...props} />;
});
Button.displayName = "Button";
