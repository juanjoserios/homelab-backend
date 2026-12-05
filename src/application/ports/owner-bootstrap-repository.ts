export interface CreateInitialOwnerInput {
  email: string;
  passwordHash: string;
  displayName: string;
  homeName: string;
  timezone: string;
}

export interface CreatedInitialOwner {
  userId: string;
  homeId: string;
}

export interface OwnerBootstrapRepository {
  createInitialOwner(
    input: CreateInitialOwnerInput,
  ): Promise<CreatedInitialOwner>;
}
