import type { ApiCommand, COMMAND_CONTRACTS, CONTROL_FORMS, ControlAction, InputFields, OperationProjection, RequestPolicy, Snapshot } from "./apiContract.generated";
import type { HistoryPreview, Inputs, Results, SessionExport } from "./apiPayloads";
import type { HistoryTrace } from "../types";

type Table = typeof COMMAND_CONTRACTS;
type Operations<C extends ApiCommand> = keyof Table[C];
type Entries<C extends ApiCommand> = C extends ApiCommand ? Table[C][Operations<C>] : never;
export type ApiContract = Entries<ApiCommand>;
type Assert<T extends true> = T;
type Same<A, B> = [A, B] extends [B, A] ? true : false;

type Keys<T> = T extends unknown ? keyof T : never;
type FieldAgreement = {
  [K in keyof InputFields]: Inputs[K] extends InputFields[K] ? Same<Keys<Inputs[K]>, keyof InputFields[K]> : false
};

// Fails the build on a missing/unused DTO, including a new inherited operation.
// No endpoint names, protocol numbers or write policies are redeclared here.
export type CheckContract = [
  Assert<Same<ApiContract["input"], keyof Inputs>>,
  Assert<Same<keyof InputFields, keyof Inputs>>,
  Assert<Same<ControlAction, keyof typeof CONTROL_FORMS>>,
  Assert<Same<FieldAgreement[keyof FieldAgreement], true>>,
  Assert<Same<ApiContract["result"], keyof Results>>,
  Assert<ApiContract extends { policy: RequestPolicy; compactProjection: OperationProjection | null } ? true : false>,
];

export type CommandsMatching<Constraint> = {
  [C in ApiCommand]: Entries<C> extends Constraint ? C : never
}[ApiCommand];
export type JsonCommand = CommandsMatching<{ handler: "Json" }>;
export type MetadataCommand = CommandsMatching<{
  handler: "Json"; view: "None"; policy: { mutatesSnapshot: false };
}>;
export type ImageCommand = CommandsMatching<{ handler: "Image" }>;

type Payload<E> = E extends { input: infer I extends keyof Inputs }
  ? I extends "History" ? Inputs[I] & { detail?: "metadata" } : Inputs[I]
  : never;
export type ApiRequest<C extends ApiCommand, Match = unknown> = C extends ApiCommand ? {
  [O in Operations<C>]: Table[C][O] extends Match
    ? Payload<Table[C][O]> & (O extends "" ? { operation?: never } : { operation: O }) : never
}[Operations<C>] : never;

type Operation<B> = B extends { operation: infer O } ? O : "";
type Reply<E, B> = E extends { result: infer R extends keyof Results }
  ? R extends "HistorySnapshotOrPreviewOrSession"
    ? B extends { view: "sidebar" } ? HistoryPreview : B extends { view: "pi-session" } ? SessionExport : Snapshot
    : R extends "SnapshotOrVersioned" ? B extends { withVersion: true } ? Results[R] : Snapshot
    : Results[R]
  : never;

// Metadata reads receive projections; raw history without detail is a trace.
export type ApiResult<C extends ApiCommand, B = ApiRequest<C>> = C extends ApiCommand
  ? Reply<Table[C][Operation<B> & Operations<C>], B> : never;
export type JsonResult<C extends JsonCommand, B> = Entries<C> extends { view: "History" }
  ? B extends { view: "pi-session" } | { detail: "metadata" } ? ApiResult<C, B> : HistoryTrace
  : ApiResult<C, B>;

export type ApiSend<Allowed extends JsonCommand> = <C extends Allowed, const B extends ApiRequest<C>>(
  command: C, body: B, signal?: AbortSignal, timeoutMs?: number | null,
) => Promise<ApiResult<C, B>>;
