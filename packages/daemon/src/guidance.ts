/**
 * The guidance a seat starts with, appended to Claude's system prompt: who the seat is, who its teammates are, how
 * to send and read mail with `rig`, then the seat's own guidance file text.
 */
export const buildGuidance = (options: {
  /** The seat's address, `name@team`. */
  readonly address: string;
  /** The addresses of the other seats in its team. */
  readonly teammates: ReadonlyArray<string>;
  /** Absolute path of the `rig` binary. */
  readonly rigPath: string;
  /** The text of the seat's guidance file. */
  readonly roleText: string;
}): string => {
  const teammates =
    options.teammates.length === 0 ? 'You have no teammates.' : `Your teammates: ${options.teammates.join(', ')}.`;
  return [
    `You are the seat ${options.address}, in a team of Claude Code agents that message each other.`,
    teammates,
    '',
    'Messaging uses the rig command:',
    `- Send a message: ${options.rigPath} send <address> <message>`,
    `- List your inbox: ${options.rigPath} inbox`,
    `- Claim a message you will act on: ${options.rigPath} inbox claim <id>`,
    `- Mark a claimed message finished: ${options.rigPath} inbox done <id>`,
    '',
    options.roleText,
  ].join('\n');
};
