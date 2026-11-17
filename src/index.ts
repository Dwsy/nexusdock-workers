import { handleRequest } from "./routes";

export { ControlDO } from "./do/ControlDO";
export { NodeDO } from "./do/NodeDO";
export { RecallDO } from "./do/RecallDO";

export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
