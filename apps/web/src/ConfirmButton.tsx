import { useEffect, useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { Swap } from "./motion.tsx";

/** For what cannot be taken back: the first press asks on the button itself, the second does it. Left alone, it stops asking. */
export function ConfirmButton({ ask, onConfirm, children, ...props }: Omit<ComponentProps<typeof Button>, "onClick" | "onBlur"> & { ask: string; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), 4000);
    return () => clearTimeout(timer);
  }, [asking]);
  const icon = props.size?.startsWith("icon");
  return (
    <Button
      {...props}
      type="button"
      variant={asking ? "destructive" : props.variant}
      size={asking && icon ? "sm" : props.size}
      className={asking ? undefined : props.className}
      aria-label={asking ? undefined : props["aria-label"]}
      onBlur={() => setAsking(false)}
      onClick={() => {
        setAsking(!asking);
        if (asking) onConfirm();
      }}
    >
      <Swap on={asking}>{asking ? ask : children}</Swap>
    </Button>
  );
}
