import type { FC } from "react";
import { HOME_HREF } from "../lib/route.ts";

type NotFoundProps = {
  what: string;
};

export const NotFound: FC<NotFoundProps> = ({ what }) => {
  return (
    <p className="py-3 text-base text-ink-2">
      {what}{" "}
      <a href={HOME_HREF} className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">
        Home
      </a>
    </p>
  );
};
