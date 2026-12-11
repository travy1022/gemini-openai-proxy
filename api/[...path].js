import worker from "../lib/worker.js";

const handle = (request) => worker.fetch(request, process.env);

// Vercel Web Standard Functions for the catch-all API route.
export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
