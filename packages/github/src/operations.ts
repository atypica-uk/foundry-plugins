/** The write operations the plugin can enable. Reads are always available. */
export const WRITE_OPERATIONS = [
  "create_issue",
  "update_issue",
  "create_issue_comment",
  "create_pull_request_review",
  "add_labels",
  "set_labels",
  "remove_label",
] as const;

/** A write operation name accepted by `writes.allow`. */
export type GithubWriteOperation = (typeof WRITE_OPERATIONS)[number];
