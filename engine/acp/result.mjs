import { RequestError } from '@agentclientprotocol/sdk/unstable';
import * as execution from '../headless/result.mjs';

export function requestError(error) {
  if (error instanceof RequestError) return error;
  const data = execution.turnFailureData(error);
  return data ? new RequestError(-32603, error.message, data) : RequestError.internalError(undefined, error.message);
}

export function turnError(error) {
  const result = execution.turnError(error);
  if (error instanceof RequestError) result.error.code = error.code;
  return result;
}

export function compileResult(frame) {
  try { return execution.compileResult(frame); }
  catch (error) { throw requestError(error); }
}

export function directResult(...args) {
  try { return execution.directResult(...args); }
  catch (error) { throw requestError(error); }
}
