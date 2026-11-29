import { Component, type ErrorInfo, type ReactNode } from "react";
import { errorMessage } from "../lib/http.ts";
import { Button } from "./Button.tsx";

type ErrorBoundaryProps = {
  children: ReactNode;
  onOpenCall?: () => void;
  onRaw?: () => void;
  /** A new value clears a caught error and renders the children again. */
  resetKey?: unknown;
};

type ErrorBoundaryState = { message: string | undefined };

/** Keeps one view's throw inside that view: it becomes one `bad` line with Open call and Raw. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { message: undefined };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { message: errorMessage(error) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(error, info.componentStack);
  }

  override componentDidUpdate(previous: ErrorBoundaryProps): void {
    if (this.state.message !== undefined && !Object.is(previous.resetKey, this.props.resetKey)) {
      this.setState({ message: undefined });
    }
  }

  override render(): ReactNode {
    const { message } = this.state;
    if (message === undefined) {
      return this.props.children;
    }
    const { onOpenCall, onRaw } = this.props;
    return (
      <div role="alert" className="flex min-h-7 flex-wrap items-center gap-x-2 text-sm text-bad">
        <span>This view failed: {message}</span>
        {onOpenCall ? (
          <Button intent="quiet" size="sm" onClick={onOpenCall}>
            Open call
          </Button>
        ) : null}
        {onRaw ? (
          <Button intent="quiet" size="sm" onClick={onRaw}>
            Raw
          </Button>
        ) : null}
      </div>
    );
  }
}
