import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { innerPad } from "@/lib/styles";
import { type DocsGroup, DocsNav } from "./DocsNav";

/** The parts every docs page shares: the index beside the text, the same index folded on phones, and the sections. */

/** Each section's number, running across the groups as in the index. */
export function sectionNumbers(groups: DocsGroup[]): Map<string, string> {
  return new Map(groups.flatMap((g) => g.sections).map((s, i) => [s.id, String(i + 1).padStart(2, "0")]));
}

/** The index on the left from lg up. */
export function DocsAside({ groups }: { groups: DocsGroup[] }) {
  return (
    <aside className="hidden border-r border-white/10 lg:block">
      <div className="scrollbar-quiet sticky top-14 max-h-[calc(100vh-3.5rem)] overflow-y-auto px-6 py-10">
        <DocsNav groups={groups} />
      </div>
    </aside>
  );
}

/** The index below lg, folded above the first section. */
export function DocsContents({ groups }: { groups: DocsGroup[] }) {
  return (
    <details className={`group/toc ${innerPad} py-4 lg:hidden`}>
      <summary className="flex cursor-pointer list-none items-center justify-between font-mono text-[13px] text-muted-foreground [&::-webkit-details-marker]:hidden">
        On this page
        <HugeiconsIcon icon={ArrowDown01Icon} size={15} className="transition-transform duration-150 group-open/toc:rotate-180" />
      </summary>
      <div className="pt-6 pb-2">
        <DocsNav groups={groups} />
      </div>
    </details>
  );
}

/**
 * One docs section on the plane, separated from the next by a hairline that spans
 * the content column. From xl the number and heading stick on the left while the
 * text runs on the right, the same split as the landing sections.
 */
export function DocsSection({ id, number, title, children }: { id: string; number?: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className={`scroll-mt-14 ${innerPad} py-12 lg:py-14 xl:grid xl:grid-cols-[minmax(0,15rem)_minmax(0,46rem)] xl:items-start xl:gap-x-12`}>
      <div className="xl:sticky xl:top-24">
        <div className="font-mono text-[13px] text-primary">{number}</div>
        <h2 className="title mt-3 xl:text-[1.75rem]">
          <a href={`#${id}`} className="transition-colors duration-150 hover:text-foreground/80">
            {title}
          </a>
        </h2>
      </div>
      <div className="mt-6 min-w-0 space-y-4 leading-7 text-pretty text-muted-foreground xl:mt-1 [&_strong]:font-medium [&_strong]:text-foreground">
        {children}
      </div>
    </section>
  );
}
