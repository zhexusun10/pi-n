import { createRunQueries } from "../runQueries";
import { request } from "./request";

export const runQueries = createRunQueries(request);
