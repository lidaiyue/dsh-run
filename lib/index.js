import { apply as applyServer } from "./server.js";
import { createWorkspaceGate } from "./trust.js";

const name = "dsh-run";

function apply(ctx) {
  const gate = createWorkspaceGate(ctx, (message) => {
    try { ctx.logger?.warn?.(`dsh-run: ${message}`); } catch {}
  });
  return applyServer(ctx, gate);
}

export { apply, name };
