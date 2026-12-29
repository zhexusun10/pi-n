import type { ComponentProps } from "react";
import type { GraphWorkbench } from "../../src/components/views/GraphWorkbench";
import { initialPlannerStream } from "../../src/services/plannerStream";

const noop = () => {};

// Individual fixtures override the actions they exercise. Keep unused
// callbacks local rather than reaching a real transport.
export const workbenchDefaults = {
  selected: "", setSelected: noop, selectedMergerId: "", setSelectedMergerId: noop,
  plannerStream: initialPlannerStream,
  onSendMessage: noop, onRequestConfirmation: noop, onControl: noop,
  onOpenEditor: noop, onOpenApproval: noop, onOpenFile: noop,
  onPreviewManualNode: async () => undefined,
  onAddManualNode: async () => false, onUpdateUnstartedNodeTask: async () => false,
} satisfies Partial<ComponentProps<typeof GraphWorkbench>>;
