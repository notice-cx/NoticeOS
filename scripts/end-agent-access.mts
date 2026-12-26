/** Ends the access of the agents a person allowed, in the identity database:
 * the codes and tokens they hold, and the permission itself. An access token is
 * signed and stored nowhere, so it ends with the permission, which every call
 * reads (agentToken, packages/postgres/src/identity.mts).
 *
 * `person` and `client` are SQL, a quoted literal or a bind placeholder, never
 * raw input. Without `client` the statements end every agent of the person. A
 * caller may add a condition of its own to each with AND. */
export function endAgentAccess(person: string, client?: string): readonly string[] {
  return [
    `DELETE FROM noticeos_identity.auth_verification WHERE strpos(value, (${person})::text) > 0${client === undefined ? '' : ` AND strpos(value, (${client})::text) > 0`}`,
    ...['auth_oauth_access_token', 'auth_oauth_refresh_token', 'auth_oauth_consent'].map(table =>
      `DELETE FROM noticeos_identity.${table} WHERE user_id = (${person})::uuid${client === undefined ? '' : ` AND client_id = (${client})::text`}`),
  ];
}
