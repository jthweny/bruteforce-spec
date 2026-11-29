import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import { createTV } from "tailwind-variants";

/**
 * Class merging that knows the theme's own names in styles.css: `rounded-panel` replaces `rounded-chip`,
 * `font-title` is a weight (not a family, so it keeps `font-mono`), `text-ref` is a size (not a colour).
 */
const merge = extendTailwindMerge({
  extend: {
    theme: {
      "radius": ["chip", "control", "panel", "overlay"],
      "font-weight": ["title", "heading"],
      "tracking": ["title", "heading"],
      "shadow": ["pop", "lift"],
      "ease": ["drawer"],
      "text": ["ref"],
      "animate": ["live", "tail-fade", "rise", "fade-in", "mark-out", "mark-in"],
    },
  },
});

export const cn = (...classes: ClassValue[]): string => {
  return merge(clsx(classes));
};

/** tailwind-variants with the same merging as cn(); import `tv` from here, not from "tailwind-variants". */
export const tv = createTV({ twMerge: merge });
