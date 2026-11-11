/**
 * SCIM service discovery (RFC 7644 section 4; shapes from RFC 7643 sections 5, 6, 7 and 8.5 to 8.7): the
 * ServiceProviderConfig, the ResourceTypes (User and Group) and the Schemas (core User, core Group and FormRec's
 * workspace extension with the `role` attribute). Only what the server does is declared: PATCH, filtering with up to 200
 * results a page, no bulk, no sort, no ETag, no password change; one authentication scheme, an OAuth bearer token.
 */
export const URN_USER = 'urn:ietf:params:scim:schemas:core:2.0:User'
export const URN_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group'
export const URN_EXT = 'urn:formrec:params:scim:schemas:extension:workspace:2.0:User'
export const URN_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse'
export const URN_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
export const URN_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error'
export const URN_SPC = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'
export const URN_RT = 'urn:ietf:params:scim:schemas:core:2.0:ResourceType'
export const URN_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Schema'
export const MAX_RESULTS = 200

const attr = (name: string, type: string, description: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  name, type, multiValued: false, description, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...more,
})

export function serviceProviderConfig(base: string): Record<string, unknown> {
  return {
    schemas: [URN_SPC],
    documentationUri: 'https://github.com/nodemode-dev/formrec/blob/main/docs/relay.md',
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_RESULTS },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{
      type: 'oauthbearertoken',
      name: 'Bearer token',
      description: 'A token the workspace owner creates in Settings, SSO and provisioning, sent as Authorization: Bearer <token> over https.',
      specUri: 'https://www.rfc-editor.org/info/rfc6750',
      documentationUri: 'https://github.com/nodemode-dev/formrec/blob/main/docs/relay.md',
      primary: true,
    }],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
  }
}

export function resourceTypes(base: string): Record<string, unknown>[] {
  return [
    {
      schemas: [URN_RT], id: 'User', name: 'User', endpoint: '/Users', description: 'A person who signs in to this workspace',
      schema: URN_USER, schemaExtensions: [{ schema: URN_EXT, required: false }],
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` },
    },
    {
      schemas: [URN_RT], id: 'Group', name: 'Group', endpoint: '/Groups', description: 'A group of people; it maps to a workspace group',
      schema: URN_GROUP,
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` },
    },
  ]
}

export function schemas(base: string): Record<string, unknown>[] {
  const meta = (id: string): Record<string, unknown> => ({ resourceType: 'Schema', location: `${base}/Schemas/${id}` })
  return [
    {
      schemas: [URN_SCHEMA], id: URN_USER, name: 'User', description: 'User Account', meta: meta(URN_USER),
      attributes: [
        attr('userName', 'string', 'The person\'s email address. It identifies the person in the workspace and cannot change.', { required: true, uniqueness: 'server' }),
        attr('externalId', 'string', 'The identifier the identity provider uses for this user.', { caseExact: true }),
        attr('name', 'complex', 'The components of the user\'s name.', {
          subAttributes: [attr('formatted', 'string', 'The full name.'), attr('givenName', 'string', 'The given name.'), attr('familyName', 'string', 'The family name.')],
        }),
        attr('displayName', 'string', 'The name shown in the workspace.'),
        attr('emails', 'complex', 'Email addresses. The userName is the address FormRec uses.', {
          multiValued: true,
          subAttributes: [attr('value', 'string', 'The address.'), attr('type', 'string', 'work or home.'), attr('primary', 'boolean', 'Whether it is the primary address.')],
        }),
        attr('active', 'boolean', 'Whether the person may sign in. Setting it to false deprovisions them at once: their sessions on the relay end.'),
        attr('groups', 'complex', 'The groups the user is in. Change membership on the Group.', {
          multiValued: true, mutability: 'readOnly',
          subAttributes: [attr('value', 'string', 'The group id.', { mutability: 'readOnly' }), attr('display', 'string', 'The group name.', { mutability: 'readOnly' })],
        }),
      ],
    },
    {
      schemas: [URN_SCHEMA], id: URN_GROUP, name: 'Group', description: 'Group', meta: meta(URN_GROUP),
      attributes: [
        attr('displayName', 'string', 'The group name.', { required: true, uniqueness: 'server' }),
        attr('externalId', 'string', 'The identifier the identity provider uses for this group.', { caseExact: true }),
        attr('members', 'complex', 'The users in the group.', {
          multiValued: true,
          subAttributes: [attr('value', 'string', 'The user id.', { mutability: 'immutable' }), attr('display', 'string', 'The user name.', { mutability: 'readOnly' })],
        }),
      ],
    },
    {
      schemas: [URN_SCHEMA], id: URN_EXT, name: 'WorkspaceUser', description: 'FormRec workspace attributes', meta: meta(URN_EXT),
      attributes: [
        attr('role', 'string', 'admin, creator, viewer or default (viewer). Without it, the role comes from the groups the owner mapped, else the default role.', { canonicalValues: ['default', 'viewer', 'creator', 'admin'] }),
      ],
    },
  ]
}
