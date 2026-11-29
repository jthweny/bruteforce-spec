import { useCallback, type FC, type ReactNode } from "react";
import { isLiveState, type CallState } from "../lib/format.ts";

export type Vote = {
  id: string;
  state: CallState;
  /** `for` backs the challenger, or the tied seed that must win; `against` backs the holder. */
  choice?: "for" | "against" | "unreadable";
};

type Dot = "for" | "against" | "unreadable" | "voting" | "pending";

const dotOf = (vote: Vote | undefined): Dot => {
  if (vote?.choice !== undefined) {
    return vote.choice;
  }
  return vote !== undefined && isLiveState(vote.state) ? "voting" : "pending";
};

const DOTS: Record<Dot, ReactNode> = {
  for: <circle cx="4" cy="4" r="3.25" className="text-ink" fill="currentColor" />,
  against: <circle cx="4" cy="4" r="3" className="text-ink" stroke="currentColor" strokeWidth="1.25" fill="none" />,
  unreadable: <path d="M1.5 1.5 6.5 6.5M6.5 1.5 1.5 6.5" className="text-ink-2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />,
  voting: (
    <g className="text-accent" fill="currentColor">
      <circle cx="4" cy="4" r="2.75" className="origin-center animate-live transform-fill" />
      <circle cx="4" cy="4" r="2.75" />
    </g>
  ),
  pending: <circle cx="4" cy="4" r="3" className="text-ink-3" stroke="currentColor" strokeWidth="1.25" strokeDasharray="1.6 1.4" fill="none" />,
};

type VoteDotsProps = {
  votes: readonly Vote[];
  /** Votes expected in all; any beyond `votes` show as not voted. */
  total?: number;
  onOpen: (id: string) => void;
  /** Names the group for screen readers, e.g. "Round 3 votes". */
  label?: string;
};

/** One dot per vote plus a tally ("1–0, 2 to come"). The whole group is one target that opens the first vote. */
export const VoteDots: FC<VoteDotsProps> = ({ votes, total, onOpen, label = "Votes" }) => {
  const count = Math.max(total ?? votes.length, votes.length);
  const dots = Array.from({ length: count }, (_, index) => dotOf(votes[index]));
  const backing = dots.filter(dot => dot === "for").length;
  const holding = dots.filter(dot => dot === "against").length;
  const unreadable = dots.filter(dot => dot === "unreadable").length;
  const toCome = count - backing - holding - unreadable;
  const tally = [`${backing}–${holding}`, toCome > 0 ? `${toCome} to come` : "", unreadable > 0 ? `${unreadable} unreadable` : ""].filter(Boolean).join(", ");
  const spoken = [`${backing} for`, `${holding} against`, toCome > 0 ? `${toCome} to come` : "", unreadable > 0 ? `${unreadable} unreadable` : ""].filter(Boolean).join(", ");
  const first = votes[0]?.id;

  const handleClick = useCallback(() => {
    if (first !== undefined) {
      onOpen(first);
    }
  }, [first, onOpen]);

  return (
    <button
      type="button"
      disabled={first === undefined}
      onClick={handleClick}
      aria-label={`${label}: ${spoken}. Open the first vote`}
      className="inline-flex h-6 items-center gap-1.5 rounded-control px-1 text-sm text-ink-2 transition-[background-color,color] duration-(--dur-press) ease-out hover:not-disabled:bg-sunken hover:not-disabled:text-ink"
    >
      <span aria-hidden="true" className="inline-flex items-center gap-1">
        {dots.map((dot, index) => (
          <svg key={votes[index]?.id ?? `slot-${index}`} viewBox="0 0 8 8" className="size-2 shrink-0 overflow-visible">
            {DOTS[dot]}
          </svg>
        ))}
      </span>
      <span aria-hidden="true" className="tabular-nums">
        {tally}
      </span>
    </button>
  );
};
