import { freshSegmentState } from "../../src/services/planningSegments.ts";

export const freshState = (source = "output") => freshSegmentState({ source, text: "", startOffset: 0 });
