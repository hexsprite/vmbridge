import { useMemo, type ComponentProps } from "react";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { highlightBash } from "@/lib/highlight-bash";

/** Everything that decides where a letter lands, the same for both layers. Without ligatures, `--` stays two dashes. */
const layout = "px-2.5 py-2 font-mono text-[13px] leading-5 break-words whitespace-pre-wrap [font-variant-ligatures:none]";

/**
 * A text field for a bash script, in color. The field's own text is see-through and lies over the same text highlighted,
 * which sets the height, so the field never scrolls by itself and the two stay lined up.
 */
export function ScriptEditor({ value, ...props }: Omit<ComponentProps<typeof Textarea>, "value" | "className"> & { value: string }) {
  const html = useMemo(() => highlightBash(value), [value]);
  return (
    <div className="relative shrink-0 rounded-lg bg-input/30">
      {/* The line break at the end gives a last, empty line its height. */}
      <pre aria-hidden className={cn(layout, "script min-h-56 border border-transparent")} dangerouslySetInnerHTML={{ __html: `${html}\n` }} />
      <Textarea
        {...props}
        value={value}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className={cn(layout, "absolute inset-0 h-full resize-none overflow-hidden text-transparent caret-foreground md:text-[13px] dark:bg-transparent")}
      />
    </div>
  );
}
