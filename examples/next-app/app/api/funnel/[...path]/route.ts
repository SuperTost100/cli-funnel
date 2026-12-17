import { createFunnel } from "cli-funnel";
import { createHandler } from "cli-funnel/server";

// Runs programs on this machine. Only run this where you trust every caller.
// No token here: the browser client sends none, and a handler with a token answers 401 without one. A token set here
// would also switch off the host check. That check refuses a browser on another machine, but a client can send any
// Host, and `next dev` listens on every interface: run `next dev -H 127.0.0.1`, or check your own session before
// calling `handler`, whenever other machines can reach this port.
const handler = createHandler(createFunnel(), {
  basePath: "/api/funnel",
  fsRoots: [process.env.PROJECTS_DIR ?? process.env.HOME!],
});

export const GET = handler;
export const POST = handler;
