import { directConfig } from "../../../services/configFields";
import type { ChatMessage, Config } from "../../../types";
import type { ApiRequest } from "../../../services/apiTypes";
import type { WorkbenchSessionRef } from "../../../services/apiContract.generated";
import { ownsOpening } from "../../conversation/application/workbenchRefs";
import type { OpeningOptions, StartResult } from "../../conversation/application/openingLifecycle";
import { ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";

export interface DirectLaunch {
  goal: string;
  options: OpeningOptions;
  workbench?: WorkbenchSessionRef;
  editedMessage?: ChatMessage;
}

export type StartDirect = (launch: DirectLaunch) => StartResult;

export function directRequest({ goal, options, workbench }: DirectLaunch, config: Config): ApiRequest<"start_direct"> {
  if (options.opening && !ownsOpening(workbench, options.opening)) {
    throw new Error("Opening belongs to another workbench session");
  }
  const input = { goal: goal.trim(), config: directConfig(config), images: options.images, literalSlash: options.literalSlash };
  return workbench ? { ...input, ...workbench, ...(options.opening && { openingTicket: options.opening.ticket }) } : input;
}

export function directFailureDisposition(error: unknown) {
  if (error instanceof CompletedWithoutResultError) return "accepted";
  if (hasUnknownOutcome(error)) return "unknown";
  if (error instanceof ApiRequestError && (error.status < 500 || [
    "DIRECT_NOT_ADMITTED", "RUN_LOOKUP_BUSY", "CAPACITY_EXCEEDED",
  ].includes(error.code))) return "rejected";
  if (error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown === false) return "rejected";
  return "unknown";
}
