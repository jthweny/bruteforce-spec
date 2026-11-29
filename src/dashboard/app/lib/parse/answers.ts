/**
 * The one answer string the server takes, built from the AnswerCard's boxes. The CLI, the `/spec` editor and MCP all
 * take one opaque string and have no join format of their own, so each non-empty answer goes under its question
 * quoted on one line (`> question`), blank lines between, and the Anything else text last. Text only in Anything else
 * is sent exactly as typed, which is today's single box.
 */

export const composeAnswers = (questions: readonly { text: string }[], answers: readonly string[], extra: string): string => {
  const blocks = questions.flatMap((question, index) => {
    const answer = answers[index]?.trim() ?? "";
    return answer ? [`> ${question.text.replace(/\s+/g, " ").trim()}\n${answer}`] : [];
  });
  if (blocks.length === 0) {
    return extra;
  }
  const rest = extra.trim();
  return [...blocks, ...(rest ? [rest] : [])].join("\n\n");
};
