import {
  and,
  asc,
  eq,
  isNull,
} from "drizzle-orm";

import { db } from "../../database/client.js";

import {
  homeMemberships,
  homes,
} from "../../database/schema/homes.js";

import type {
  ActiveHomeMembership,
  ActiveHomeSummary,
  HomeMembershipRepository,
  HomeRole,
} from "../../application/ports/home-membership-repository.js";

const parseHomeRole = (role: string): HomeRole => {
  switch (role) {
    case "OWNER":
    case "ADMIN":
    case "MEMBER":
    case "VIEWER":
      return role;

    default:
      throw new Error(`Unsupported home membership role: ${role}`);
  }
};

export class PostgresHomeMembershipRepository
  implements HomeMembershipRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async findActiveMembership(
    userId: string,
    homeId: string,
  ): Promise<ActiveHomeMembership | null> {
    const rows = await this.database
      .select({
        homeId: homeMemberships.homeId,
        userId: homeMemberships.userId,
        role: homeMemberships.role,
      })
      .from(homeMemberships)
      .innerJoin(
        homes,
        eq(homeMemberships.homeId, homes.id),
      )
      .where(
        and(
          eq(homeMemberships.userId, userId),
          eq(homeMemberships.homeId, homeId),
          eq(homeMemberships.status, "ACTIVE"),
          isNull(homes.deletedAt),
        ),
      )
      .limit(1);

    const membership = rows[0];

    if (!membership) {
      return null;
    }

    return {
      homeId: membership.homeId,
      userId: membership.userId,
      role: parseHomeRole(membership.role),
    };
  }

  async listActiveByUserId(
    userId: string,
  ): Promise<ActiveHomeSummary[]> {
    const rows = await this.database
      .select({
        homeId: homes.id,
        name: homes.name,
        timezone: homes.timezone,
        role: homeMemberships.role,
      })
      .from(homeMemberships)
      .innerJoin(
        homes,
        eq(homeMemberships.homeId, homes.id),
      )
      .where(
        and(
          eq(homeMemberships.userId, userId),
          eq(homeMemberships.status, "ACTIVE"),
          isNull(homes.deletedAt),
        ),
      )
      .orderBy(asc(homes.name));

    return rows.map((row) => ({
      homeId: row.homeId,
      name: row.name,
      timezone: row.timezone,
      role: parseHomeRole(row.role),
    }));
  }
}
