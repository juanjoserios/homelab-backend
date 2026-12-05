export interface OpaqueTokenService {
  generate(): string;

  hash(token: string): string;
}
