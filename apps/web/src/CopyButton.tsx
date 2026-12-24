import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { Copy01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

export function CopyButton({ value, label = "Copy", icon = Copy01Icon }: { value: string; label?: string; icon?: typeof Copy01Icon }) {
  const [hovered, setHovered] = useState(false);
  const [result, setResult] = useState<"Copied" | "Copy failed" | null>(null);
  return (
    // Stay open while showing the result: the tooltip closes itself on click, which would hide it.
    <Tooltip open={hovered || result !== null} onOpenChange={setHovered}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          onClick={async (event) => {
            setResult((await copyText(value, event.currentTarget)) ? "Copied" : "Copy failed");
            setTimeout(() => setResult(null), 1500);
          }}
        >
          <span className="grid place-items-center *:col-start-1 *:row-start-1">
            <HugeiconsIcon icon={icon} strokeWidth={1.75} className={cn("transition-[opacity,scale] duration-200", result === "Copied" && "scale-50 opacity-0")} />
            <svg aria-hidden viewBox="0 0 24 24" data-done={result === "Copied"} className="text-success" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 14L8.5 17.5L19 6.5" pathLength={1} className="tick" />
            </svg>
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{result ?? label}</TooltipContent>
    </Tooltip>
  );
}
