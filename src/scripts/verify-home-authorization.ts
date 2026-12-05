import assert from "node:assert/strict";

import {
  HomeAuthorizationService,
} from "../application/homes/home-authorization-service.js";

import type {
  ActiveHomeMembership,
  ActiveHomeSummary,
  HomeMembershipRepository,
  HomeRole,
} from "../application/ports/home-membership-repository.js";

import type {
  HomePermission,
} from "../application/homes/home-authorization-service.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const HOME_ID = "00000000-0000-4000-8000-000000000002";

class MemoryMembershipRepository implements HomeMembershipRepository {
  constructor(
    private readonly role: HomeRole | null,
  ) {}

  async findActiveMembership(
    userId: string,
    homeId: string,
  ): Promise<ActiveHomeMembership | null> {
    if (
      userId !== USER_ID ||
      homeId !== HOME_ID ||
      this.role === null
    ) {
      return null;
    }

    return {
      userId,
      homeId,
      role: this.role,
    };
  }

  async listActiveByUserId(
    userId: string,
  ): Promise<ActiveHomeSummary[]> {
    if (userId !== USER_ID || this.role === null) {
      return [];
    }

    return [{
      homeId: HOME_ID,
      name: "HomeLab Test",
      timezone: "America/Argentina/Cordoba",
      role: this.role,
    }];
  }
}

const policy: Record<HomeRole, Record<HomePermission, boolean>> = {
  OWNER: {
    VIEW_HOME: true,
    CONTROL_DEVICES: true,
    MANAGE_DEVICES: true,
    MANAGE_MEMBERS: true,
    MANAGE_HOME: true,
  },
  ADMIN: {
    VIEW_HOME: true,
    CONTROL_DEVICES: true,
    MANAGE_DEVICES: true,
    MANAGE_MEMBERS: true,
    MANAGE_HOME: false,
  },
  MEMBER: {
    VIEW_HOME: true,
    CONTROL_DEVICES: true,
    MANAGE_DEVICES: false,
    MANAGE_MEMBERS: false,
    MANAGE_HOME: false,
  },
  VIEWER: {
    VIEW_HOME: true,
    CONTROL_DEVICES: false,
    MANAGE_DEVICES: false,
    MANAGE_MEMBERS: false,
    MANAGE_HOME: false,
  },
};

const permissions = Object.keys(policy.OWNER) as HomePermission[];
const roles = Object.keys(policy) as HomeRole[];

const run = async (): Promise<void> => {
  console.log("===== HOME AUTHORIZATION VERIFICATION =====");

  let checked = 0;

  for (const role of roles) {
    const service = new HomeAuthorizationService(
      new MemoryMembershipRepository(role),
    );

    for (const permission of permissions) {
      const result = await service.authorize(
        USER_ID,
        HOME_ID,
        permission,
      );

      const expected = policy[role][permission];

      assert.equal(
        result.status === "ALLOWED",
        expected,
        `${role} permission ${permission}`,
      );

      if (expected) {
        assert.equal(result.status, "ALLOWED");
        if (result.status === "ALLOWED") {
          assert.equal(result.membership.role, role);
        }
      } else {
        assert.equal(result.status, "FORBIDDEN");
        if (result.status === "FORBIDDEN") {
          assert.equal(result.membership.role, role);
        }
      }

      checked += 1;
    }

    console.log(`[PASS] Permission matrix for ${role}.`);
  }

  const nonMemberService = new HomeAuthorizationService(
    new MemoryMembershipRepository(null),
  );

  const nonMemberResult = await nonMemberService.authorize(
    USER_ID,
    HOME_ID,
    "VIEW_HOME",
  );

  assert.equal(nonMemberResult.status, "NOT_MEMBER");
  console.log("[PASS] Non-member denied.");

  const listedHomes = await new HomeAuthorizationService(
    new MemoryMembershipRepository("VIEWER"),
  ).listHomesForUser(USER_ID);

  assert.equal(listedHomes.length, 1);
  assert.equal(listedHomes[0]?.role, "VIEWER");
  console.log("[PASS] Active home membership listing.");

  console.log(`[PASS] ${checked} role-permission combinations checked.`);
  console.log("===== ALL HOME AUTHORIZATION CHECKS PASSED =====");
};

run().catch((error: unknown) => {
  console.error("Home authorization verification failed:", error);
  process.exitCode = 1;
});
