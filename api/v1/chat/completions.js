import worker from "../../../lib/tuned.js";

const handle = (request) => worker.fetch(request, process.env);

export const POST = handle;
export const OPTIONS = handle;
