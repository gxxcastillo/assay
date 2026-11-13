/**
 * The one definition of a project id: letters, digits, ".", "_" and "-", starting with a letter or
 * digit, at most 64 characters. A project id names the project's store directory, so it must be
 * usable as a single directory name. The configuration check and the store both use this.
 */
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The rule in words, for messages. */
export const PROJECT_ID_RULE =
  'letters, digits, ".", "_" and "-", starting with a letter or digit, at most 64 characters';

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}
