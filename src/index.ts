import { handleRequest } from "./routes";

export { ControlDO } from "./do/ControlDO";
export { NodeDO } from "./do/NodeDO";

// RecallDO 已整栈砍除（2026-12-11）。保留一个空壳类导出仅为满足 Cloudflare
// 迁移规则：已部署的 DO 类不能凭空消失，wrangler.toml 的 deleted_classes
// 迁移（tag v2）会真正销毁其实例；待该迁移生效后再删除本导出。
export class RecallDO {}

export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
