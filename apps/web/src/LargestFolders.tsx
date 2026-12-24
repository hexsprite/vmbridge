import type { VmFolder, VmInfo } from "@vmbridge/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { api } from "./api.ts";

const size = (bytes: number) => (bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${Math.round(bytes / 2 ** 20)} MB`);

/** What fills a VM that cannot wake for a full disk. Only the user decides that one of these goes. */
export function LargestFolders({ vm, folders }: { vm: VmInfo; folders: VmFolder[] }) {
  const action = useAction();
  if (!folders.length) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {vm.provider === "ssh" ? "Free some space on the machine, then wake the VM." : `No large folder was found. Free space in ${vm.providerLabel}'s own console.`}
      </p>
    );
  }
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">Largest folders</h3>
      <ItemGroup className="gap-1.5">
        {folders.map(({ path, bytes }) => (
          <Item key={path} variant="outline" size="sm" className="flex-nowrap">
            <ItemContent className="min-w-0">
              <ItemTitle className="font-mono text-xs break-all">{path}</ItemTitle>
              <ItemDescription className="text-xs">{size(bytes)}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="outline" size="sm" disabled={action.busy}>
                    Delete
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete this folder?</AlertDialogTitle>
                    <AlertDialogDescription asChild>
                      <div className="flex flex-col gap-3">
                        <code className="rounded-md bg-muted px-2 py-1.5 text-xs break-all text-foreground">{path}</code>
                        <p>
                          {size(bytes)} on {vm.name} goes for good, with any work in it that is not pushed. Then the VM wakes.
                        </p>
                      </div>
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => void action.run(() => api(`/vms/${vm.id}/delete-folder`, { body: { path } }))}>
                      Delete folder
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
      {action.error && <p className="text-xs text-destructive">{action.error}</p>}
    </section>
  );
}
