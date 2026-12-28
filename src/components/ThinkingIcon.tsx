import { createLucideIcon } from "lucide-react";

export const ThinkingIcon = createLucideIcon("ThoughtBubble", [
  ["path", {
    key: "bubble",
    d: "M6 15a4.8 4.8 0 0 1-.4-9.5 5.8 5.8 0 0 1 9.7-2.3 4 4 0 0 1 5.2 3.5 4.5 4.5 0 0 1-1.6 8.3 5.5 5.5 0 0 1-8.2 2A4 4 0 0 1 6 15Z",
  }],
  ["circle", { key: "tail", cx: "5.5", cy: "19.5", r: "1.6" }],
  ["path", { key: "dots", d: "M1.5 22.5h.01M8 10h.01M12 10h.01M16 10h.01", strokeWidth: "2.5" }],
]);
