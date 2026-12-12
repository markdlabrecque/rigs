/**
 * The guidance a seat starts with, appended to Claude's system prompt: who the seat is, who its teammates are, how
 * to send and read mail with `crew`, then the seat's own guidance file text.
 */
export const buildGuidance = (options: {
  /** The seat's address, `name@team`. */
  readonly address: string;
  /** The addresses of the other seats in its team. */
  readonly teammates: ReadonlyArray<string>;
  /** Absolute path of the `crew` binary. */
  readonly crewPath: string;
  /** The text of the seat's guidance file. */
  readonly roleText: string;
}): string => {
  const teammates =
    options.teammates.length === 0 ? 'You have no teammates.' : `Your teammates: ${options.teammates.join(', ')}.`;
  return [
    `You are the seat ${options.address}, in a team of Claude Code agents that message each other.`,
    teammates,
    '',
    'Messaging uses the crew command:',
    `- Send a message: ${options.crewPath} send <address> <message>`,
    `- List your inbox: ${options.crewPath} inbox`,
    `- Claim every message you receive: ${options.crewPath} inbox claim <id>`,
    `- Mark a claimed message finished: ${options.crewPath} inbox done <id>`,
    '- A message can arrive more than once; ignore an id you have already handled.',
    `- \`user\` is the person watching. Mail from \`user\` comes from them; answer it in your reply. To reach them yourself, for a question or a result they asked for: ${options.crewPath} send user <message>.`,
    '',
    options.roleText,
  ].join('\n');
};
