import type {
  ActiveHomeMembership,
  ActiveHomeSummary,
  HomeMembershipRepository,
  HomeRole,
} from "../ports/home-membership-repository.js";

export type HomePermission =
  | "VIEW_HOME"
  | "CONTROL_DEVICES"
  | "MANAGE_DEVICES"
  | "MANAGE_MEMBERS"
  | "MANAGE_HOME";

export type HomeAuthorizationResult =
  | {
      status: "ALLOWED";
      membership: ActiveHomeMembership;
    }
  | {
      status: "NOT_MEMBER";
    }
  | {
      status: "FORBIDDEN";
      membership: ActiveHomeMembership;
    };

const PERMISSION_ROLES: Record<
  HomePermission,
  readonly HomeRole[]
> = {
  VIEW_HOME: [
    "OWNER",
    "ADMIN",
    "MEMBER",
    "VIEWER",
  ],

  CONTROL_DEVICES: [
    "OWNER",
    "ADMIN",
    "MEMBER",
  ],

  MANAGE_DEVICES: [
    "OWNER",
    "ADMIN",
  ],

  MANAGE_MEMBERS: [
    "OWNER",
    "ADMIN",
  ],

  MANAGE_HOME: [
    "OWNER",
  ],
};

export class HomeAuthorizationService {
  constructor(
    private readonly memberships: HomeMembershipRepository,
  ) {}

  async authorize(
    userId: string,
    homeId: string,
    permission: HomePermission,
  ): Promise<HomeAuthorizationResult> {
    const membership =
      await this.memberships.findActiveMembership(
        userId,
        homeId,
      );

    if (!membership) {
      return {
        status: "NOT_MEMBER",
      };
    }

    const allowedRoles = PERMISSION_ROLES[permission];

    if (!allowedRoles.includes(membership.role)) {
      return {
        status: "FORBIDDEN",
        membership,
      };
    }

    return {
      status: "ALLOWED",
      membership,
    };
  }

  async listHomesForUser(
    userId: string,
  ): Promise<ActiveHomeSummary[]> {
    return this.memberships.listActiveByUserId(userId);
  }
}
