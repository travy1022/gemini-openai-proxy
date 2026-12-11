import worker from "../lib/worker.js";

// Vercel's Node.js Function fetch interface uses the Web Request/Response API.
export default {
  fetch(request) {
    return worker.fetch(request, process.env);
  },
};
