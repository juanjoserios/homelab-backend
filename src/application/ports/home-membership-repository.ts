export type HomeRole =
  | "OWNER"
  | "ADMIN"
  | "MEMBER"
  | "VIEWER";

export interface ActiveHomeMembership {
  homeId: string;
  userId: string;
  role: HomeRole;
}

export interface ActiveHomeSummary {
  homeId: string;
  name: string;
  timezone: string;
  role: HomeRole;
}

export interface HomeMembershipRepository {
  findActiveMembership(
    userId: string,
    homeId: string,
  ): Promise<ActiveHomeMembership | null>;

  listActiveByUserId(
    userId: string,
  ): Promise<ActiveHomeSummary[]>;
}
