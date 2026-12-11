import worker from "../../lib/worker.js";

const handle = (request) => worker.fetch(request, process.env);

export const GET = handle;
export const OPTIONS = handle;
