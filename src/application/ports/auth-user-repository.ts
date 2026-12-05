export interface AuthUserRecord {
  id: string;
  email: string;
  passwordHash: string;
  displayName: string;
}

export interface AuthUserRepository {
  findActiveByEmail(email: string): Promise<AuthUserRecord | null>;
}
