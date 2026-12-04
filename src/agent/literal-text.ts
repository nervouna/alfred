// The text of a confirmation card, shown literally. The app shows a question's text as inline Markdown, so a link would show its
// words and not its address, and emphasis would vanish. A confirmation is where the owner reads what will be written, so Alfred
// puts a backslash before each character that inline Markdown gives a meaning to, and the app shows the characters as they are.
// A reader that shows the text as plain text (a push notification) takes the backslashes out again.

/** The headers of the cards built by `confirmation` (task-tools.ts): the questions whose text is escaped. AskUserQuestion's own keep their Markdown. */
export const CONFIRMATION_HEADERS = ["新任务", "改任务", "新 bot", "改 bot", "新监视", "电脑权限", "外部操作", "新摩擦记录", "问助手"] as const;
export type ConfirmationHeader = (typeof CONFIRMATION_HEADERS)[number];

/**
 * The characters that get a backslash: those inline Markdown gives a meaning to, and the colon and the full stop. The parser the app
 * uses also turns a bare address (`https://…`, `www.…`) into a link and, inside one, keeps the backslash of an escape in the shown
 * text; a colon and a full stop that are escaped keep it from seeing an address at all, so the text shows as it was written.
 */
const SPECIAL = /[\\`*_~[\]()<>&!:.]/g;
const ESCAPED = /\\([\\`*_~[\]()<>&!:.])/g;

export function escapeMarkdown(text: string): string {
  return text.replace(SPECIAL, "\\$&");
}

/** The text of a card as plain text: what `escapeMarkdown` put in front of its characters is taken out. */
export function unescapeMarkdown(text: string): string {
  return text.replace(ESCAPED, "$1");
}
