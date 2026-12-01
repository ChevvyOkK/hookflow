export type Role = 'owner' | 'admin' | 'viewer';
export const ROLES: readonly Role[] = ['owner', 'admin', 'viewer'];

export type Permission =
  | 'read' // every GET of org resources
  | 'write' // create/update/delete apps, endpoints, event types; send messages; retry deliveries
  | 'manage_keys' // list, create, revoke API keys
  | 'manage_members' // add, change role, remove members
  | 'grant_owner' // promote to owner, demote or remove an owner
  | 'read_audit';

const MATRIX: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set<Permission>([
    'read',
    'write',
    'manage_keys',
    'manage_members',
    'grant_owner',
    'read_audit',
  ]),
  admin: new Set<Permission>(['read', 'write', 'manage_keys', 'manage_members', 'read_audit']),
  viewer: new Set<Permission>(['read']),
};

export function can(role: Role, permission: Permission): boolean {
  return MATRIX[role].has(permission);
}
