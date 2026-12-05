import {
  createHash,
  randomBytes,
} from "node:crypto";

import type {
  OpaqueTokenService,
} from "../../application/ports/opaque-token-service.js";

export class NodeOpaqueTokenService implements OpaqueTokenService {
  generate(): string {
    return randomBytes(32).toString("base64url");
  }

  hash(token: string): string {
    return createHash("sha256")
      .update(token, "utf8")
      .digest("hex");
  }
}
