import worker from "../../../lib/worker.js";

const handle = (request) => worker.fetch(request, process.env);

export const POST = handle;
export const OPTIONS = handle;
